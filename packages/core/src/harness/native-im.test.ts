import { describe, expect, test } from "bun:test";
import { toolDefinition, type ModelMessage } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { z } from "zod";
import type { MessageEnvelope } from "@tsukaima/contracts";
import type { ContextPromptProvider } from "../context.ts";
import type { ConversationAnswer } from "./chat-host-types.ts";
import { TanStackConversationHost } from "./index.ts";

const envelope = (id: string, text: string): MessageEnvelope => ({
	channelId: "synthetic-im",
	channelKind: "onebot-v11",
	conversationKey: { groupId: "synthetic-group", kind: "group", peerId: "speaker-1" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Synthetic speaker", id: "speaker-1", platformId: "speaker-1" },
	source: { messageId: id, timestampMs: Date.now() },
});

async function waitFor(read: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!read()) {
		if (Date.now() >= deadline) throw new Error("condition timed out");
		await Bun.sleep(10);
	}
}

describe("native IM turn composition", () => {
	test("restores ambient history and durable turn controls after restart", async () => {
		const persistence = memoryPersistence();
		const first = new TanStackConversationHost({ adapter: fakeText(), persistence });
		const conversationId = await first.createConversation();
		await first.append({
			classification: "ambient",
			conversationId,
			envelope: envelope("restart-ambient", "synthetic ambient before restart"),
			submittedAtMs: Date.now(),
		});
		await first.append({
			conversationId,
			envelope: envelope("restart-initial", "synthetic question before restart"),
			forceSubmit: true,
			submittedAtMs: Date.now(),
			turnContext: { classification: "direct", promptHooks: "restart prompt hook" },
		});
		await first.close({ recoverable: true });

		const adapter = fakeText({ model: "fake-restart-im" });
		let requestMessages: readonly ModelMessage[] = [];
		adapter.setResponses([
			({ request }) => {
				requestMessages = request.messages;
				return { text: "recovered" };
			},
		]);
		const answers: ConversationAnswer[] = [];
		const contextProvider: ContextPromptProvider = {
			renderPersona: async () => "Synthetic persona",
			renderTurnContext: async ({ triggers }) =>
				triggers.flatMap((trigger) =>
					trigger.promptHooks === undefined
						? []
						: [{ key: "prompt-hooks", text: trigger.promptHooks }],
				),
		};
		const reopened = new TanStackConversationHost({
			adapter,
			contextProvider,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			persistence,
		});
		try {
			expect(await reopened.resumePendingRuns()).toBe(1);
			await waitFor(() => answers.length === 1);
			const text = JSON.stringify(requestMessages);
			expect(text).toContain("synthetic ambient before restart");
			expect(text).toContain("synthetic question before restart");
			expect(text).toContain("restart prompt hook");
		} finally {
			await reopened.close();
		}
	});

	test("injects the joined steer metadata into the next tool-round request", async () => {
		const adapter = fakeText({ model: "fake-steer" });
		let allowToolToFinish!: () => void;
		const toolCanFinish = new Promise<void>((resolve) => {
			allowToolToFinish = resolve;
		});
		let markToolStarted!: () => void;
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		const hold = toolDefinition({
			description: "Hold a synthetic tool turn open",
			inputSchema: z.object({}),
			name: "hold_turn",
		}).server(async () => {
			markToolStarted();
			await toolCanFinish;
			return { ok: true };
		});
		let secondRequest: readonly ModelMessage[] = [];
		adapter.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_turn" }] },
			({ request }) => {
				secondRequest = request.messages;
				return { text: "both inputs included" };
			},
		]);
		const answers: ConversationAnswer[] = [];
		const contextProvider: ContextPromptProvider = {
			renderPersona: async () => "Synthetic persona",
			renderTurnContext: async ({ triggers }) =>
				triggers.flatMap((trigger) =>
					trigger.promptHooks === undefined
						? []
						: [{ key: "prompt-hooks", text: trigger.promptHooks }],
				),
		};
		const host = new TanStackConversationHost({
			adapter,
			contextProvider,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			persistence: memoryPersistence(),
			toolRegistrations: [{ name: "hold_turn", surface: "chat", tool: hold }],
		});
		try {
			const conversationId = await host.createConversation();
			await host.append({
				conversationId,
				envelope: envelope("initial", "synthetic initial question"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
				turnContext: { classification: "direct", promptHooks: "initial prompt hook" },
			});
			await toolStarted;
			await host.append({
				conversationId,
				envelope: envelope("steer", "synthetic important interruption"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
				turnContext: { classification: "direct", promptHooks: "steer prompt hook" },
				whenBusy: "steer",
			});
			allowToolToFinish();
			await waitFor(() => answers.length === 1);
			expect(
				secondRequest.some(
					(message) =>
						typeof message.content === "string" && message.content.includes("steer prompt hook"),
				),
			).toBe(true);
			expect(
				secondRequest.some(
					(message) =>
						typeof message.content === "string" &&
						message.content.includes("synthetic important interruption"),
				),
			).toBe(true);
			expect(
				secondRequest.filter(
					(message) =>
						typeof message.content === "string" && message.content.includes("steer prompt hook"),
				),
			).toHaveLength(1);
		} finally {
			allowToolToFinish();
			await host.close();
		}
	});
});
