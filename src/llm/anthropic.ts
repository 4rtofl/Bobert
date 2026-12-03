import Anthropic from "@anthropic-ai/sdk";
import {
	MAX_FILE_READS,
	MAX_SKILL_READS,
	MAX_TOOL_CALLS,
	MAX_WEB_SEARCHES,
} from "../config/models";
import { type SigwCaller, sigwAnthropicClient, sigwErrorMessage } from "./sigw";
import { ToolInputRecorder } from "./tool-input-diagnostics";
import {
	countsTowardLimit,
	FILES_REJECTED,
	runChatTool,
	TOOL_LIMIT_REACHED,
	type ToolOutcome,
} from "./tools";
import {
	type ChatFile,
	type ChatMessage,
	type ChatRequest,
	type ChatResult,
	type ChatTool,
	describeError,
	LlmError,
	type LlmErrorKind,
	type ModelCheckResult,
	type Source,
	sumUsage,
	type TokenUsage,
} from "./types";

type Effort = NonNullable<Anthropic.OutputConfig["effort"]>;

/** Claudeで選べる思考の深さ(浅い順)。仕様: docs/spec/llm-cost.md「/effortの選択肢」 */
export const CLAUDE_EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly Effort[];

function isClaudeEffort(value: string): value is Effort {
	return (CLAUDE_EFFORTS as readonly string[]).includes(value);
}

/** 検索結果を絞り込む、新しい版のWeb検索を使えるClaude。ほかのClaudeは、古い版を使う */
const DYNAMIC_WEB_SEARCH_MODELS: ReadonlySet<string> = new Set([
	"claude-sonnet-5-5",
	"claude-opus-5-5",
	"claude-fable-5-1",
]);

/** サーバー側の処理が長くて、返答が途中で止まった(pause_turn)ときに、続きを頼む回数の上限 */
const MAX_CONTINUATIONS = 3;

/**
 * 1回の返答で、AIとやり取りする回数の上限。続きを頼むときと、道具の結果を返すときに数える。
 * スキルを読む分とファイルを読む分は、道具の呼び出しの上限とは別に数えるので、その回数を足す
 */
const MAX_ROUNDS = MAX_TOOL_CALLS + 5 + MAX_SKILL_READS + MAX_FILE_READS;

/**
 * sigw経由で、Claudeを呼ぶ。費用は、callerの人にかかる。
 * 思考(thinking)は指定しない。現行のClaudeは、省略するとモデルが必要に応じて考える。
 * - Web検索はサーバー側で動く。処理が長いと返答が途中で止まる(pause_turn)ので、そのときは続きを頼む
 * - Bobertの道具をAIが呼んだら、実行して結果を返し、続きを頼む。呼び出しが上限に達したら、道具を使わずに答えさせる
 */
export async function chatWithAnthropic(
	caller: SigwCaller,
	request: ChatRequest,
): Promise<ChatResult> {
	const client = sigwAnthropicClient(caller);
	const messages: Anthropic.MessageParam[] =
		request.messages.map(toMessageParam);
	// 道具の定義は、毎回同じ並びにする(キャッシュのため)。Bobertの道具、Web検索の順
	const tools: Anthropic.Messages.ToolUnion[] = [
		...request.tools.map(toAnthropicTool),
		...(request.webSearch ? [webSearchTool(request.model)] : []),
	];
	const responses: Anthropic.Message[] = [];
	/** 最後の答えが始まる応答。道具の結果を返したら、その次の応答から数え直す */
	let answerFrom = 0;
	let continuations = 0;
	let toolCalls = 0;
	// 道具の引数を読めずに失敗したとき、届いた引数を調べるため
	const toolInputs = new ToolInputRecorder();
	// 長い返答でも打ち切られないよう、ストリーミングで受けて最後にまとめる
	const send = () => {
		const stream = client.messages.stream({
			model: request.model,
			max_tokens: request.maxTokens,
			// 毎回同じ並びの会話を渡すので、最後のブロックまでを自動でキャッシュする
			// (仕様: docs/spec/architecture.md「プロンプトキャッシュ」)
			cache_control: { type: "ephemeral" },
			...(tools.length > 0 ? { tools } : {}),
			...(request.tools.length > 0 && toolCalls >= MAX_TOOL_CALLS
				? { tool_choice: { type: "none" } }
				: {}),
			system: request.system.map((text) => ({ type: "text", text })),
			messages,
			...(request.effort !== null && isClaudeEffort(request.effort)
				? { output_config: { effort: request.effort } }
				: {}),
		});
		toolInputs.watch(stream);
		return stream.finalMessage();
	};
	try {
		while (responses.length < MAX_ROUNDS) {
			let message: Anthropic.Message;
			try {
				message = await send();
			} catch (error) {
				// 道具の結果に入れたファイルを、受け付けなかった(大きすぎる、壊れている、パスワード付きなど)。
				// 1つのファイルのために返答全体が失敗しないよう、そのファイルを外して、1回だけ送り直す
				if (!filesRejected(error) || !dropToolFiles(messages)) {
					throw error;
				}
				message = await send();
			}
			responses.push(message);
			if (
				message.stop_reason === "pause_turn" &&
				continuations < MAX_CONTINUATIONS
			) {
				continuations++;
				// 止まったところまでの返答を渡すと、その続きから始まる
				messages.push({ role: "assistant", content: message.content });
				continue;
			}
			const uses = message.content.filter(
				(block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
			);
			if (message.stop_reason !== "tool_use" || uses.length === 0) {
				break;
			}
			messages.push({ role: "assistant", content: message.content });
			const results: Anthropic.ToolResultBlockParam[] = [];
			let endsTurn = false;
			for (const use of uses) {
				// スキルを読む道具とファイルを読む道具は、上限に数えない(道具が自分で回数を数える)
				const counted = countsTowardLimit(request.tools, use.name);
				const outcome =
					!counted || toolCalls < MAX_TOOL_CALLS
						? await runChatTool(request.tools, use.name, use.input)
						: TOOL_LIMIT_REACHED;
				if (counted) {
					toolCalls++;
				}
				endsTurn ||= outcome.endsTurn === true;
				results.push(toolResultBlock(use.id, outcome));
			}
			answerFrom = responses.length;
			// 道具が、やり取りを終えるよう求めた(「Jevに聞く」で、Jevが答えた)。結果はAIに返さない
			if (endsTurn) {
				break;
			}
			// 道具の結果は、まとめて1つのメッセージで返す
			messages.push({ role: "user", content: results });
		}
	} catch (error) {
		if (!(error instanceof Anthropic.APIError)) {
			toolInputs.logLastRound();
		}
		throw toLlmError(error);
	}

	const blocks = responses.flatMap((message) => message.content);
	const stopReason = responses.at(-1)?.stop_reason;
	const requestUsages = responses.map((message) => usageOf(message.usage));
	return {
		// 道具を呼ぶ前の前置き(「調べます」など)は、答えに入れない
		text: responses
			.slice(answerFrom)
			.flatMap((message) => message.content)
			.flatMap((block) => (block.type === "text" ? [block.text] : []))
			.join(""),
		stopReason:
			stopReason === "max_tokens"
				? "max_tokens"
				: stopReason === "refusal"
					? "refusal"
					: "end",
		usage: sumUsage(requestUsages),
		requestUsages,
		sources: sourcesOf(blocks),
		toolCalls,
	};
}

/** 道具の結果。文だけなら文のまま渡す。画像やPDFがあれば、文の後に並べる */
function toolResultBlock(
	toolUseId: string,
	outcome: ToolOutcome,
): Anthropic.ToolResultBlockParam {
	return {
		type: "tool_result",
		tool_use_id: toolUseId,
		content:
			outcome.files.length === 0
				? outcome.content
				: [
						{ type: "text", text: outcome.content },
						...outcome.files.map(({ file }) => fileBlock(file)),
					],
		...(outcome.isError ? { is_error: true } : {}),
	};
}

/** 画像とPDFは、URLのまま渡す。Anthropicが読みに行く */
function fileBlock(
	file: ChatFile,
): Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam {
	if (file.type === "image") {
		return { type: "image", source: { type: "url", url: file.url } };
	}
	// 中身ごと渡すPDF(data URL。知識チャンネルのPowerPointをPDFにしたもの)は、base64で渡す
	const inline = INLINE_PDF.exec(file.url);
	return {
		type: "document",
		source:
			inline === null
				? { type: "url", url: file.url }
				: {
						type: "base64",
						media_type: "application/pdf",
						data: inline[1] ?? "",
					},
		title: file.filename,
	};
}

/** 中身ごと渡すPDFのdata URL(OpenRouterは、そのまま受け付ける) */
const INLINE_PDF = /^data:application\/pdf;base64,(.*)$/s;

/** ファイルを受け付けなかったときの失敗か(400と413) */
function filesRejected(error: unknown): boolean {
	return (
		error instanceof Anthropic.BadRequestError ||
		(error instanceof Anthropic.APIError && error.status === 413)
	);
}

/**
 * 最後に返した道具の結果から、画像とPDFを外し、渡せなかったことを書き足す。
 * それより前の道具の結果のファイルは、受け付けられているので残す。外すものがなければfalse
 */
function dropToolFiles(messages: Anthropic.MessageParam[]): boolean {
	const last = messages.at(-1);
	if (last?.role !== "user" || typeof last.content === "string") {
		return false;
	}
	let dropped = false;
	const content = last.content.map((block): Anthropic.ContentBlockParam => {
		if (block.type !== "tool_result" || !Array.isArray(block.content)) {
			return block;
		}
		const texts = block.content.filter((part) => part.type === "text");
		if (texts.length === block.content.length) {
			return block;
		}
		dropped = true;
		return {
			...block,
			content: [...texts, { type: "text", text: FILES_REJECTED }],
		};
	});
	if (dropped) {
		messages[messages.length - 1] = { ...last, content };
	}
	return dropped;
}

/**
 * Bobertの道具を、Anthropicの形にする。
 * eager_input_streaming は付けない。付けると、入力はJSONとして確かめられないまま届き、
 * 壊れた入力(最後の括弧が1つ多い、など)を、道具に渡す前にSDKが読んで、返答全体が失敗する。
 * Bobertは入力を届き終わってから使うので、生成されながら届かなくても困らない
 */
function toAnthropicTool(tool: ChatTool): Anthropic.Messages.ToolUnion {
	return {
		name: tool.name,
		description: tool.description,
		input_schema: tool.inputSchema,
	};
}

/**
 * Web検索の道具。1回の返答で使える回数に上限を設ける。
 * 自分たちのサーバーの人は日本にいるので、日本向けの検索結果になるよう、地域を日本にする。
 */
function webSearchTool(model: string): Anthropic.Messages.ToolUnion {
	const common = {
		name: "web_search",
		max_uses: MAX_WEB_SEARCHES,
		user_location: {
			type: "approximate",
			country: "JP",
			timezone: "Asia/Tokyo",
		},
	} as const;
	return DYNAMIC_WEB_SEARCH_MODELS.has(model)
		? { ...common, type: "web_search_20260209" }
		: { ...common, type: "web_search_20250305" };
}

/** 使ったトークン数。Anthropicのinput_tokensは、キャッシュを使わなかった分だけなので、キャッシュの分を足す */
function usageOf(usage: Anthropic.Usage): TokenUsage {
	const cacheRead = usage.cache_read_input_tokens ?? 0;
	const cacheWrite = usage.cache_creation_input_tokens ?? 0;
	return {
		inputTokens: usage.input_tokens + cacheRead + cacheWrite,
		outputTokens: usage.output_tokens,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
		webSearchRequests: usage.server_tool_use?.web_search_requests ?? 0,
		costUsd: null,
	};
}

/** 本文が引用したWebページ(出典)。同じURLは1つにまとめる */
function sourcesOf(blocks: readonly Anthropic.ContentBlock[]): Source[] {
	const sources = new Map<string, Source>();
	for (const block of blocks) {
		if (block.type !== "text") {
			continue;
		}
		for (const citation of block.citations ?? []) {
			if (
				citation.type === "web_search_result_location" &&
				!sources.has(citation.url)
			) {
				sources.set(citation.url, { url: citation.url, title: citation.title });
			}
		}
	}
	return [...sources.values()];
}

/**
 * 「その他」で入力されたClaudeのモデルを、sigw経由で使えるか確かめる。
 * 料金のかからない、モデルの情報のAPIを呼ぶ。選べる思考の深さも、モデルの情報から取り出す。
 */
export async function checkAnthropicModel(
	caller: SigwCaller,
	modelId: string,
): Promise<ModelCheckResult> {
	const client = sigwAnthropicClient(caller, 1);
	try {
		const model = await client.models.retrieve(modelId);
		// Web検索を使えるかの情報がなければ、使えることにする
		return {
			status: "found",
			efforts: claudeEfforts(model.capabilities),
			webSearch:
				model.capabilities?.server_tools?.web_search?.supported ?? true,
			maxInputTokens: model.max_input_tokens ?? null,
		};
	} catch (error) {
		// 形の正しくないIDは、404ではなく400になることがある
		if (
			error instanceof Anthropic.NotFoundError ||
			error instanceof Anthropic.BadRequestError
		) {
			return { status: "not_found" };
		}
		if (
			error instanceof Anthropic.AuthenticationError ||
			error instanceof Anthropic.PermissionDeniedError
		) {
			return { status: "invalid_key" };
		}
		return { status: "unavailable", detail: describeError(error) };
	}
}

/**
 * モデルの情報から、選べる思考の深さを取り出す。古いモデルには、選べない段階がある。
 * 情報がなければ(応答に含まれないことがある)、Claudeの段階をすべて選べることにする。
 */
function claudeEfforts(
	capabilities: Anthropic.ModelCapabilities | null | undefined,
): string[] {
	const effort = capabilities?.effort;
	if (!effort) {
		return [...CLAUDE_EFFORTS];
	}
	if (!effort.supported) {
		return [];
	}
	return CLAUDE_EFFORTS.filter((level) => effort[level]?.supported === true);
}

function toMessageParam(message: ChatMessage): Anthropic.MessageParam {
	return {
		role: message.role,
		content: message.parts.map(
			(part): Anthropic.ContentBlockParam =>
				part.type === "text"
					? { type: "text", text: part.text }
					: fileBlock(part),
		),
	};
}

/**
 * SDKの例外を、失敗の種類に分ける。
 * APIのエラーは、種類とステータスだけを持つ(エラーの文に、送った内容の一部が入ることがあるため)
 */
export function toLlmError(error: unknown): LlmError {
	if (error instanceof Anthropic.APIConnectionError) {
		return new LlmError(
			"unavailable",
			null,
			"connection failed",
			describeError(error),
		);
	}
	if (!(error instanceof Anthropic.APIError)) {
		return new LlmError(
			"unknown",
			null,
			"unexpected error",
			unexpectedErrorDetail(error),
		);
	}
	const status = error.status ?? null;
	const message = `Anthropic API error ${status} ${error.type ?? ""}`.trim();
	// sigw自身が断ったときは(上限額に達した、など)、sigwの文を本人に見せる
	const sigw = sigwErrorMessage(
		(error.error as { error?: { message?: unknown } } | undefined)?.error
			?.message,
	);
	return new LlmError(apiErrorKind(error), status, message, null, sigw);
}

/**
 * SDKが決まった文で出す例外(応答の読み取りの失敗など)。文の先頭で見分け、捕まえた部分だけを残す。
 * 捕まえた部分の後ろには、返答の一部(道具の引数のJSONなど)が続くことがあるので、残さない
 */
const SDK_ERROR_PATTERNS: readonly RegExp[] = [
	/^stream ended without producing a (?:Message with role=assistant|content block with type=text)/,
	/^stream has ended, this shouldn't happen/,
	/^request ended without sending any chunks/,
	/^Unexpected event order, got [a-z_]+ before receiving "message_stop"/,
	/^Unable to parse tool parameter JSON from model/,
	/^Failed to parse structured output/,
	/^Cannot iterate over a consumed stream/,
	/^Attempted to iterate over a response with no body/,
];

/** 文に返答の一部が入らない、プログラムの誤りの例外。これだけは、文をそのまま残す */
const CODE_ERROR_NAMES = new Set(["TypeError", "RangeError", "ReferenceError"]);

/**
 * 予期しない例外の、原因の調査のための説明。
 * 応答の読み取りの失敗などは、エラーの文に返答の一部が入りうるので、文は、SDKの決まった文と、
 * プログラムの誤り(TypeErrorなど)のときだけ残す。ほかは名前と文の長さだけにする。
 * 元の例外(cause)も同じ決まりで添え、どこで投げたかが分かるよう、呼び出し履歴の先頭の行を付ける
 */
export function unexpectedErrorDetail(error: unknown): string {
	if (!(error instanceof Error)) {
		return typeof error;
	}
	const parts = [safeErrorText(error)];
	if (error.cause !== undefined) {
		parts.push(
			`cause: ${error.cause instanceof Error ? safeErrorText(error.cause) : typeof error.cause}`,
		);
	}
	const origin = error.cause instanceof Error ? error.cause : error;
	const frames = stackFrames(origin);
	if (frames.length > 0) {
		parts.push(`at ${frames.join(" < ")}`);
	}
	return parts.join(" | ").slice(0, 500);
}

/** 例外の名前と、残してよい文 */
function safeErrorText(error: Error): string {
	const known = SDK_ERROR_PATTERNS.map(
		(pattern) => pattern.exec(error.message)?.[0],
	).find((match) => match !== undefined);
	if (known !== undefined) {
		return `${error.name}: ${known}`;
	}
	if (CODE_ERROR_NAMES.has(error.name)) {
		return `${error.name}: ${error.message.slice(0, 200)}`;
	}
	return `${error.name} (message: ${error.message.length} chars)`;
}

/** 呼び出し履歴の、先頭の2行(関数名とファイルの位置) */
function stackFrames(error: Error): string[] {
	return (error.stack ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("at "))
		.slice(0, 2)
		.map((line) => line.slice(3));
}

/** APIのエラーの、失敗の種類 */
function apiErrorKind(
	error: InstanceType<typeof Anthropic.APIError>,
): LlmErrorKind {
	if (error instanceof Anthropic.AuthenticationError) {
		return "invalid_key";
	}
	if (error.type === "billing_error" || error.status === 402) {
		return "insufficient_credit";
	}
	if (error instanceof Anthropic.PermissionDeniedError) {
		return "forbidden";
	}
	if (error instanceof Anthropic.NotFoundError) {
		return "model_not_found";
	}
	if (error instanceof Anthropic.RateLimitError) {
		return "rate_limited";
	}
	if (error instanceof Anthropic.InternalServerError) {
		return "unavailable";
	}
	if (error.status === 413) {
		return "too_large";
	}
	if (error instanceof Anthropic.BadRequestError) {
		return "bad_request";
	}
	return "unknown";
}
