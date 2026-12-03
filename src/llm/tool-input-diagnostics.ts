import type Anthropic from "@anthropic-ai/sdk";
import { logEvent } from "../log";

/**
 * ストリームで届いた、道具の引数(tool_use と server_tool_use の input)のJSONの断片を、
 * ブロックごとにつなげて覚える。AIの呼び出しが予期しない形で失敗したとき、
 * 引数を読めなかったのかを調べ、返答の中身を残さずにログに書く。
 *
 * SDKは、引数のJSONを、ブロックの終わりか、次のリクエストを作るときに初めて読む。
 * そこで失敗すると、Bobertには応答が渡らないので、届いた断片をここで別に覚えておく
 */
export class ToolInputRecorder {
	/** 応答ごとの、道具の引数のブロック(添字は、応答の中のブロックの位置) */
	private readonly rounds: Map<number, RecordedToolInput>[] = [];

	/** 1つの応答のストリームを見張る。応答ごとに呼ぶ */
	watch(stream: {
		on(
			event: "streamEvent",
			listener: (event: Anthropic.MessageStreamEvent) => void,
		): unknown;
	}): void {
		const blocks = new Map<number, RecordedToolInput>();
		this.rounds.push(blocks);
		stream.on("streamEvent", (event) => {
			if (event.type === "content_block_start") {
				const block = event.content_block;
				if (block.type === "tool_use" || block.type === "server_tool_use") {
					blocks.set(event.index, {
						blockType: block.type,
						tool: block.name,
						json: "",
					});
				}
				return;
			}
			if (
				event.type === "content_block_delta" &&
				event.delta.type === "input_json_delta"
			) {
				const block = blocks.get(event.index);
				if (block !== undefined) {
					block.json += event.delta.partial_json;
				}
			}
		});
	}

	/**
	 * 道具の引数を含む、最後の応答の引数を調べて、ログに書く。
	 * 引数ごとに、道具の名前、長さ、JSONとして読めたか、読めなければその理由と、失敗した位置の前後の形を書く
	 */
	logLastRound(): void {
		const blocks = this.rounds.findLast((round) => round.size > 0);
		if (blocks === undefined) {
			return;
		}
		for (const block of blocks.values()) {
			logEvent("llm", "tool_input_checked", {
				tool: block.tool,
				blockType: block.blockType,
				length: block.json.length,
				...inspectJson(block.json),
			});
		}
	}
}

interface RecordedToolInput {
	blockType: "tool_use" | "server_tool_use";
	tool: string;
	/** 届いた断片をつなげたもの */
	json: string;
}

/** JSONとして読めたか。読めなければ、理由(引用された部分を除く)と、失敗した位置の前後の形 */
export function inspectJson(
	json: string,
): { parsed: true } | { parsed: false; error: string; around?: string } {
	if (json === "") {
		return { parsed: true };
	}
	try {
		JSON.parse(json);
		return { parsed: true };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const position = /position (\d+)/.exec(message)?.[1];
		return {
			parsed: false,
			error: withoutQuotes(message),
			...(position === undefined
				? {}
				: { around: shapeAround(json, Number(position)) }),
		};
	}
}

/** エラーの文から、JSONの一部を引用した部分(「"…" is not valid JSON」や「'x'」)を除く */
function withoutQuotes(message: string): string {
	return message
		.replace(/, ".*" is not valid JSON/s, ', "…" is not valid JSON')
		.replace(/'[^']*'/g, "'…'")
		.slice(0, 200);
}

/**
 * 位置の前後の文字を、形だけにする。JSONの記号と空白はそのまま、英字は a、数字は 0、
 * ほかの記号は .、ASCIIでない文字は あ、制御文字は <U+000A> のように書く。位置には ⟨ここ⟩ を挟む
 */
export function shapeAround(
	json: string,
	position: number,
	radius = 40,
): string {
	const start = Math.max(0, position - radius);
	const end = Math.min(json.length, position + radius);
	return `${start > 0 ? "…" : ""}${shapeOf(json.slice(start, position))}⟨ここ⟩${shapeOf(json.slice(position, end))}${end < json.length ? "…" : ""}`;
}

function shapeOf(text: string): string {
	let shape = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) {
			shape += `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`;
		} else if (/[{}[\]":,\\ ]/.test(char)) {
			shape += char;
		} else if (/[A-Za-z]/.test(char)) {
			shape += "a";
		} else if (/[0-9]/.test(char)) {
			shape += "0";
		} else if (code < 0x80) {
			shape += ".";
		} else {
			shape += "あ";
		}
	}
	return shape;
}
