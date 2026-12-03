import { afterEach, describe, expect, it, vi } from "vitest";
import { chatWithAnthropic } from "../src/llm/anthropic";
import { inspectJson, shapeAround } from "../src/llm/tool-input-diagnostics";
import type { ChatRequest, ChatTool } from "../src/llm/types";
import { anthropicStreamOf, mockFetch, TEST_CALLER } from "./helpers";

afterEach(() => {
	vi.restoreAllMocks();
});

const tool: ChatTool = {
	name: "create_video",
	description: "動画を作る",
	inputSchema: { type: "object", properties: {} },
	run: async () => "作り始めました",
};

function request(): ChatRequest {
	return {
		model: "claude-sonnet-5-5",
		system: ["共通の指示"],
		messages: [{ role: "user", parts: [{ type: "text", text: "動画にして" }] }],
		effort: null,
		webSearch: false,
		tools: [tool],
		maxTokens: 1000,
	};
}

/** console.log に書かれたログのうち、componentとeventが合うもの */
function loggedEvents(
	spy: { mock: { calls: unknown[][] } },
	component: string,
	event: string,
): Record<string, unknown>[] {
	return spy.mock.calls
		.map(([line]): Record<string, unknown> | null => {
			try {
				return JSON.parse(String(line)) as Record<string, unknown>;
			} catch {
				return null;
			}
		})
		.filter(
			(entry): entry is Record<string, unknown> =>
				entry?.component === component && entry.event === event,
		);
}

describe("道具の引数を読めなかったときのログ", () => {
	it("届いた引数が壊れたJSONなら、道具の名前と、理由と、位置の前後の形を書き、中身は書かない", async () => {
		const log = vi.spyOn(console, "log");
		mockFetch(() =>
			anthropicStreamOf(
				[
					{
						type: "tool_use",
						id: "toolu_1",
						name: "create_video",
						rawInput: '{"script":{"title":"秘密の題","text":"改行\nあり"}}',
					},
				],
				{ stopReason: "tool_use" },
			),
		);

		await expect(
			chatWithAnthropic(TEST_CALLER, request()),
		).rejects.toMatchObject({ kind: "unknown" });

		const [checked] = loggedEvents(log, "llm", "tool_input_checked");
		expect(checked).toMatchObject({
			tool: "create_video",
			blockType: "tool_use",
			parsed: false,
		});
		expect(checked?.error).toMatch(/^Bad control character in string literal/);
		expect(checked?.around).toContain("ああ⟨ここ⟩<U+000A>ああ");
		expect(JSON.stringify(checked)).not.toContain("秘密");
	});

	it("道具の引数が読めれば、ログは書かない", async () => {
		const log = vi.spyOn(console, "log");
		mockFetch(() => anthropicStreamOf([{ type: "text", text: "答えです" }]));

		await chatWithAnthropic(TEST_CALLER, request());

		expect(loggedEvents(log, "llm", "tool_input_checked")).toEqual([]);
	});
});

describe("JSONの調べ", () => {
	it("読めるJSONと空の文字列は、読めたとする", () => {
		expect(inspectJson('{"a":1}')).toEqual({ parsed: true });
		expect(inspectJson("")).toEqual({ parsed: true });
	});

	it("エラーの文から、引用されたJSONの一部を除く", () => {
		const result = inspectJson('{"a":秘密}');
		expect(result.parsed).toBe(false);
		expect(JSON.stringify(result)).not.toContain("秘密");
	});

	it("位置の前後を、文字の種類だけの形にする", () => {
		expect(shapeAround('{"t":"Ab1-あ\t"}', 6)).toBe(
			'{"a":"⟨ここ⟩aa0.あ<U+0009>"}',
		);
	});
});
