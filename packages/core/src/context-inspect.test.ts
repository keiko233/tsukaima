import { describe, expect, test } from "bun:test";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { conversationPolicySchema, defaultConversationPolicy } from "@tsukaima/contracts";
import { TanStackConversationHost } from "./harness/index.ts";
import type { Extension } from "./model-types.ts";

const envelope = (id: string, text: string) => ({
	channelId: "test",
	channelKind: "webui" as const,
	conversationKey: { kind: "webui" as const },
	id,
	mentions: [],
	parts: [{ text, type: "text" as const }],
	sender: { displayName: "Tester", id: "user-1", platformId: "user-1" },
	source: { timestampMs: 1 },
});

describe("inspectConversationContext", () => {
	test("returns undefined for invalid or unknown conversation ids", async () => {
		const host = new TanStackConversationHost({ persistence: memoryPersistence() });
		try {
			expect(await host.inspectConversationContext("not-a-number")).toBeUndefined();
			expect(await host.inspectConversationContext("10003")).toBeUndefined();
		} finally {
			await host.close();
		}
	});

	test("applies conversation compaction policy to the active agent", async () => {
		const host = new TanStackConversationHost({ persistence: memoryPersistence() });
		try {
			const conversationId = await host.createConversation();
			await host.updatePolicy(
				conversationId,
				conversationPolicySchema.parse({
					...defaultConversationPolicy,
					compaction: {
						backgroundTokens: 12_000,
						enabled: true,
						keepRecentTokens: 9_000,
						reserveTokens: 4_096,
						triggerTokens: 0,
					},
				}),
			);

			const stats = await host.inspectConversationContext(conversationId);
			expect(stats?.autocompact).toEqual({
				backgroundTokens: 12_000,
				bufferTokens: 4_096,
				enabled: true,
				keepRecentTokens: 9_000,
			});

			await host.updatePolicy(
				conversationId,
				conversationPolicySchema.parse({
					...defaultConversationPolicy,
					compaction: {
						backgroundTokens: 12_000,
						enabled: true,
						keepRecentTokens: 9_000,
						reserveTokens: 4_096,
						triggerTokens: 100_000,
					},
				}),
			);
			const triggered = await host.inspectConversationContext(conversationId);
			expect(triggered?.autocompact.bufferTokens).toBe(28_000);

			await host.updatePolicy(
				conversationId,
				conversationPolicySchema.parse({
					...defaultConversationPolicy,
					compaction: {
						backgroundTokens: 12_000,
						enabled: true,
						keepRecentTokens: 9_000,
						reserveTokens: 4_096,
						triggerTokens: 200_000,
					},
				}),
			);
			const clamped = await host.inspectConversationContext(conversationId);
			expect(clamped?.autocompact.bufferTokens).toBe(2_048);
		} finally {
			await host.close();
		}
	});

	test("accounts for prompt sections, offered/deferred tools, omission filters, and free space", async () => {
		const extension: Extension = {
			name: "test-tools",
			tools: [
				{
					callers: ["model"],
					description: "Search notes",
					execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
					name: "search_notes",
					parameters: {
						properties: { query: { type: "string" } },
						required: ["query"],
						type: "object",
					},
				},
				{
					callers: ["model"],
					deferred: true,
					description: "Heavy deferred tool",
					execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
					name: "heavy_tool",
					parameters: {
						properties: { path: { type: "string" } },
						required: ["path"],
						type: "object",
					},
				},
				{
					callers: ["model"],
					description: "Restricted coding tool",
					execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
					name: "coding_exec",
					parameters: {
						properties: { cmd: { type: "string" } },
						required: ["cmd"],
						type: "object",
					},
				},
			],
		};

		const answers: string[] = [];
		const host = new TanStackConversationHost({
			contextProvider: {
				renderTurnContext: async () => [
					{ key: "memories", text: "- [conversation/fact] User likes tea" },
				],
				renderPersona: async () => "You are Tsukaima, a traveling witch.",
				renderPolicy: async () => "Conversation contract:\n- Access: private open",
			},
			extensions: [extension],
			onAnswer: (answer) => {
				answers.push(answer.text);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			await host.append({
				conversationId,
				envelope: envelope("m1", "Hello Tsukaima, remember anything about tea?"),
				forceSubmit: true,
				submittedAtMs: 1,
			});
			for (let attempt = 0; attempt < 50 && answers.length === 0; attempt += 1) {
				await Bun.sleep(20);
			}

			const stats = await host.inspectConversationContext(conversationId, {
				omittedTools: ["coding_exec"],
			});
			expect(stats).toBeDefined();
			if (stats === undefined) throw new Error("Expected context stats");

			expect(stats.contextWindow).toBeGreaterThan(0);
			expect(stats.messageCount).toBeGreaterThanOrEqual(1);
			expect(stats.categories.personaTokens).toBeGreaterThan(0);
			expect(stats.categories.policyTokens).toBeGreaterThan(0);
			expect(stats.categories.memoriesTokens).toBeGreaterThan(0);
			expect(stats.categories.toolsTokens).toBeGreaterThan(0);
			expect(stats.deferredToolsTokens).toBeGreaterThan(0);

			expect(stats.tools.map((tool) => tool.name)).toEqual([
				"search_notes",
				"tool_search",
				"heavy_tool",
			]);
			expect(stats.tools.find((tool) => tool.name === "heavy_tool")?.deferred).toBe(true);
			expect(stats.tools.find((tool) => tool.name === "search_notes")?.deferred).toBe(false);

			const categorySum =
				stats.categories.messagesTokens +
				stats.categories.toolsTokens +
				stats.categories.personaTokens +
				stats.categories.policyTokens +
				stats.categories.memoriesTokens +
				stats.categories.turnContextTokens +
				stats.categories.otherSystemTokens;
			expect(stats.usedTokens).toBe(categorySum);
			expect(stats.usedTokens + stats.autocompact.bufferTokens + stats.freeSpaceTokens).toBe(
				stats.contextWindow,
			);
		} finally {
			await host.close();
		}
	});

	test("loads deferred tools through tool_search and keeps removed tools undiscoverable", async () => {
		const extension: Extension = {
			name: "test-deferred",
			tools: [
				{
					callers: ["model"],
					deferred: true,
					description: "Search notes by keyword",
					execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
					name: "search_notes",
					parameters: { properties: { query: { type: "string" } }, type: "object" },
				},
				{
					callers: ["model"],
					deferred: true,
					description: "Edit a repository file",
					execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
					name: "edit_file",
					parameters: { properties: { path: { type: "string" } }, type: "object" },
				},
			],
		};
		const host = new TanStackConversationHost({
			extensions: [extension],
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const initial = await host.inspectConversationContext(conversationId);
			expect(initial?.tools.map((tool) => tool.name)).toEqual([
				"tool_search",
				"search_notes",
				"edit_file",
			]);
			expect(initial?.tools.filter((tool) => tool.deferred).map((tool) => tool.name)).toEqual([
				"search_notes",
				"edit_file",
			]);

			await host.updateToolAccess(conversationId, { remove: ["edit_file"] });
			const filtered = await host.inspectConversationContext(conversationId);
			expect(filtered?.tools.map((tool) => tool.name)).toEqual(["tool_search", "search_notes"]);
			expect(filtered?.deferredToolsTokens).toBeGreaterThan(0);

			await host.setModelToolAllowlist(conversationId, []);
			const disabled = await host.inspectConversationContext(conversationId);
			expect(disabled?.tools).toEqual([]);
			await host.setModelToolAllowlist(conversationId, ["search_notes", "edit_file"]);
			await host.updateToolAccess(conversationId, { remove: ["edit_file"] });
			const restored = await host.inspectConversationContext(conversationId);
			expect(restored?.tools.map((tool) => tool.name)).toEqual(["search_notes"]);
		} finally {
			await host.close();
		}
	});

	test("compacts long context, resets context head with handoff, and aborts pending activity", async () => {
		const host = new TanStackConversationHost({
			persistence: memoryPersistence(),
			responses: [
				"reply-1",
				"reply-2",
				"reply-3",
				"reply-4",
				"Compacted summary of earlier turns.",
			],
		});
		try {
			const conversationId = await host.createConversation();
			const noopCompact = await host.compactConversation(conversationId);
			expect(noopCompact.compacted).toBe(false);
			expect(noopCompact.entryId).toBeNull();
			expect(noopCompact.submissionId).toBeNull();

			await host.append({
				conversationId,
				envelope: envelope("short-1", "hi there"),
				forceSubmit: true,
				submittedAtMs: 1,
			});

			const largeChunk = "alpha beta gamma delta ".repeat(1_500);
			for (let idx = 1; idx <= 3; idx += 1) {
				await host.append({
					conversationId,
					envelope: envelope(`big-${idx}`, `${idx}: ${largeChunk}`),
					forceSubmit: true,
					submittedAtMs: idx + 1,
				});
			}

			for (let attempt = 0; attempt < 50; attempt += 1) {
				const stats = await host.inspectConversationContext(conversationId);
				if ((stats?.messageCount ?? 0) >= 8) break;
				await Bun.sleep(20);
			}

			const compacted = await host.compactConversation(conversationId, "Keep key facts");
			expect(compacted.compacted).toBe(true);
			expect(compacted.entryId).not.toBeNull();

			const postCompact = await host.inspectConversationContext(conversationId);
			expect(postCompact?.compacted).toBe(true);

			await host.resetConversation(conversationId, "Resume cleanly from here");
			const postReset = await host.inspectConversationContext(conversationId);
			expect(postReset?.baselineSummary).toBe("Resume cleanly from here");
			expect(postReset?.messageCount).toBe(1);

			await host.append({
				collectOnly: true,
				conversationId,
				envelope: envelope("queued-1", "pending burst"),
				submittedAtMs: 100,
			});
			await host.abortConversation(conversationId);
		} finally {
			await host.close();
		}
	});

	test("seedConversationBaseline compacts previous session via summarizer, carries forward, and falls back safely", async () => {
		const summaryCalls: Array<{
			instructions?: string;
			previousSummary?: string;
			transcript: string;
		}> = [];
		let shouldFail = false;
		const host = new TanStackConversationHost({
			contextProvider: {
				renderPersona: async () => "persona",
				summarizeCompaction: async (request) => {
					summaryCalls.push({
						...(request.instructions === undefined ? {} : { instructions: request.instructions }),
						...(request.previousSummary === undefined
							? {}
							: { previousSummary: request.previousSummary }),
						transcript: request.transcript,
					});
					if (shouldFail) throw new Error("provider unavailable");
					return `Baseline summary #${summaryCalls.length}`;
				},
			},
			persistence: memoryPersistence(),
			responses: ["reply-day-1", "reply-day-2"],
		});
		try {
			const emptySource = await host.createConversation();
			const emptyTarget = await host.createConversation();
			expect(await host.seedConversationBaseline(emptyTarget, emptySource)).toEqual({
				method: "none",
				seeded: false,
				summaryChars: 0,
			});

			const day1 = await host.createConversation();
			await host.append({
				conversationId: day1,
				envelope: envelope("d1-1", "Let's plan the weekend hike"),
				forceSubmit: true,
				submittedAtMs: 1,
			});
			for (let attempt = 0; attempt < 50; attempt += 1) {
				const stats = await host.inspectConversationContext(day1);
				if ((stats?.messageCount ?? 0) >= 2) break;
				await Bun.sleep(20);
			}

			const day2 = await host.createConversation();
			const day2Seed = await host.seedConversationBaseline(day2, day1);
			expect(day2Seed.seeded).toBe(true);
			expect(day2Seed.method).toBe("llm");
			expect(summaryCalls).toHaveLength(1);
			expect(summaryCalls[0]?.instructions).toBeUndefined();
			expect(summaryCalls[0]?.previousSummary).toBeUndefined();
			expect(summaryCalls[0]?.transcript).toContain("weekend hike");
			expect((await host.inspectConversationContext(day2))?.messageCount).toBe(1);
			const day2Stats = await host.inspectConversationContext(day2);
			expect(day2Stats?.compacted).toBe(true);
			expect(day2Stats?.baselineSummary).toBe("Baseline summary #1");
			expect(await host.readBaselineSummary(day2)).toBe("Baseline summary #1");

			const day3 = await host.createConversation();
			const day3Seed = await host.seedConversationBaseline(day3, day2);
			expect(day3Seed.seeded).toBe(true);
			expect(day3Seed.method).toBe("carry-forward");
			expect(summaryCalls).toHaveLength(1);

			await host.append({
				conversationId: day3,
				envelope: envelope("d3-1", "Remember to bring rain jackets"),
				forceSubmit: true,
				submittedAtMs: 2,
			});
			for (let attempt = 0; attempt < 50; attempt += 1) {
				const stats = await host.inspectConversationContext(day3);
				if ((stats?.messageCount ?? 0) >= 3) break;
				await Bun.sleep(20);
			}

			const day4 = await host.createConversation();
			const day4Seed = await host.seedConversationBaseline(day4, day3);
			expect(day4Seed.seeded).toBe(true);
			expect(day4Seed.method).toBe("llm");
			expect(summaryCalls).toHaveLength(2);
			expect(summaryCalls[1]?.previousSummary).toBe("Baseline summary #1");
			expect(summaryCalls[1]?.transcript).toContain("rain jackets");

			shouldFail = true;
			const day5 = await host.createConversation();
			const day5Seed = await host.seedConversationBaseline(day5, day3);
			expect(day5Seed.seeded).toBe(true);
			expect(day5Seed.method).toBe("fallback");
			expect((await host.inspectConversationContext(day5))?.messageCount).toBe(1);

			const day6 = await host.createConversation();
			const day6Seed = await host.seedConversationBaseline(day6, day2, {
				carryForwardPreviousSummary: false,
			});
			expect(day6Seed).toEqual({ method: "none", seeded: false, summaryChars: 0 });
			expect(await host.readBaselineSummary(day6)).toBeNull();
			expect(await host.readBaselineSummary("not-a-number")).toBeNull();
		} finally {
			await host.close();
		}
	});
});
