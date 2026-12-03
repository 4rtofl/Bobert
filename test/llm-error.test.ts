import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { toLlmError, unexpectedErrorDetail } from "../src/llm/anthropic";

describe("予期しない例外の、調査のための説明", () => {
	it("SDKの決まった文は、決まった部分だけを残し、後ろに続く返答の一部は残さない", () => {
		const error = new Anthropic.AnthropicError(
			'Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: bad. JSON: {"script":"秘密の台本"}',
		);
		const detail = unexpectedErrorDetail(error);
		expect(detail).toMatch(
			/^Error: Unable to parse tool parameter JSON from model \| at /,
		);
		expect(detail).not.toContain("秘密の台本");
	});

	it("知らない文は、名前と文の長さだけを残す", () => {
		const error = new Anthropic.AnthropicError("返答の一部を含む文");
		expect(unexpectedErrorDetail(error)).toMatch(
			/^Error \(message: 9 chars\) \| at /,
		);
	});

	it("元の例外(cause)は、同じ決まりで添える。プログラムの誤りの文は残す", () => {
		const cause = new TypeError(
			"Cannot read properties of undefined (reading 'input')",
		);
		const error = new Anthropic.AnthropicError(cause.message);
		error.cause = cause;
		expect(unexpectedErrorDetail(error)).toMatch(
			/^Error \(message: \d+ chars\) \| cause: TypeError: Cannot read properties of undefined \(reading 'input'\) \| at /,
		);
	});

	it("元の例外の文に返答の一部が入りうるもの(SyntaxErrorなど)は、名前だけを添える", () => {
		const cause = new SyntaxError('Unexpected token, "秘密" is not valid JSON');
		const error = new Anthropic.AnthropicError(cause.message);
		error.cause = cause;
		const detail = unexpectedErrorDetail(error);
		expect(detail).toContain("cause: SyntaxError (message:");
		expect(detail).not.toContain("秘密");
	});

	it("Errorでない値は、型だけを残す", () => {
		expect(unexpectedErrorDetail("文字列")).toBe("string");
	});

	it("toLlmError は、APIのエラーでない例外の説明を detail に入れる", () => {
		const error = toLlmError(
			new Anthropic.AnthropicError("request ended without sending any chunks"),
		);
		expect(error.kind).toBe("unknown");
		expect(error.status).toBeNull();
		expect(error.detail).toMatch(
			/^Error: request ended without sending any chunks/,
		);
	});
});
