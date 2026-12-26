import { describe, expect, test } from "bun:test";
import { formatSendToolResult } from "./send-note.ts";

function parseTextResult(result: ReturnType<typeof formatSendToolResult>): Record<string, unknown> {
	const first = result.content[0];
	if (first?.type !== "text") throw new Error("expected text content");
	return JSON.parse(first.text) as Record<string, unknown>;
}

describe("formatSendToolResult", () => {
	test("marks normal current-chat sends as delivered without media warning", () => {
		const formatted = parseTextResult(
			formatSendToolResult(
				"send",
				{ text: "hello" },
				{ chatKind: "group", platformConversationId: "10001" },
				{ platformMessageId: "42" },
			),
		);
		expect(formatted.deliveredToCurrentChat).toBe(true);
		expect(formatted.mediaDegraded).toBeUndefined();
		expect(String(formatted.note)).toContain("TSUKAIMA_LURK");
	});

	test("surfaces degradedMedia warning on current-chat send instead of claiming silent delivery", () => {
		const formatted = parseTextResult(
			formatSendToolResult(
				"send",
				{ parts: [{ sourceUrl: "/outside/clip.mp4", type: "video" }] },
				{ chatKind: "group", platformConversationId: "10001" },
				{
					degradedMedia: [
						{ partType: "video", reason: "Local media file is outside allowed roots" },
					],
					platformMessageId: "43",
				},
			),
		);
		expect(formatted.deliveredToCurrentChat).toBe(true);
		expect(formatted.mediaDegraded).toBe(true);
		expect(formatted.degradedMedia).toEqual([
			{ partType: "video", reason: "Local media file is outside allowed roots" },
		]);
		expect(String(formatted.note)).toContain("WARNING");
		expect(String(formatted.note)).toContain("NOT sent");
		expect(String(formatted.note)).not.toContain("Do not write a status report");
	});

	test("surfaces degradedMedia warning on cross-chat send", () => {
		const formatted = parseTextResult(
			formatSendToolResult(
				"send",
				{ groupId: "20002", parts: [{ sourceUrl: "/outside/clip.mp4", type: "video" }] },
				{ chatKind: "group", platformConversationId: "10001" },
				{
					degradedMedia: [
						{ partType: "video", reason: "Local media file is outside allowed roots" },
					],
					platformMessageId: "44",
				},
			),
		);
		expect(formatted.deliveredToCurrentChat).toBeUndefined();
		expect(formatted.mediaDegraded).toBe(true);
		expect(String(formatted.note)).toContain("WARNING");
		expect(String(formatted.note)).toContain("NOT sent");
	});
});
