import { describe, expect, test } from "bun:test";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { createHarnessHost, defineHarness } from "@tanstack/ai-harness";
import {
	defineAIPersistence,
	memoryLogState,
	memoryLogStore,
	memoryPersistence,
} from "@tanstack/ai-persistence";
import { z } from "zod";
import {
	SurfaceIsolationError,
	TSUKAIMA_CHAT_HARNESS_NAME,
	assertNoCodingToolsOnChatSurface,
	assertSurfaceToolIsolation,
	filterToolsForSurface,
	type TsukaimaToolRegistration,
} from "./index.ts";

describe("TanStack AI harness foundation", () => {
	test("enforces strict chat vs workspace tool surface isolation", () => {
		const readTool = toolDefinition({
			description: "Read a worktree file",
			inputSchema: z.object({ path: z.string() }),
			name: "read",
		}).server(async () => ({ content: "ok" }));

		const memoryTool = toolDefinition({
			description: "Recall synthetic memory",
			inputSchema: z.object({ query: z.string() }),
			name: "memory_recall",
		}).server(async () => ({ items: [] }));

		const registrations: TsukaimaToolRegistration[] = [
			{ name: "read", surface: "coding", tool: readTool },
			{ name: "memory_recall", surface: "chat", tool: memoryTool },
		];

		expect(() => assertNoCodingToolsOnChatSurface(registrations)).toThrow(SurfaceIsolationError);

		const chatTools = filterToolsForSurface(registrations, "chat");
		expect(chatTools.map((tool) => tool.name)).toEqual(["memory_recall"]);

		const workspaceTools = filterToolsForSurface(registrations, "workspace");
		expect(workspaceTools.map((tool) => tool.name)).toEqual(["read"]);

		// Even if a caller mislabels a reserved coding tool as "both", chat filtering excludes it.
		const mislabeled: TsukaimaToolRegistration[] = [
			{ name: "bash", surface: "both", tool: readTool },
		];
		expect(() => assertNoCodingToolsOnChatSurface(mislabeled)).toThrow(SurfaceIsolationError);
		expect(filterToolsForSurface(mislabeled, "chat")).toEqual([]);
	});

	test("runs a deterministic fakeText chat turn and recoverable restart through HarnessHost", async () => {
		const logState = memoryLogState();
		const mem = memoryPersistence();
		const makePersistence = () =>
			defineAIPersistence({
				stores: {
					log: memoryLogStore({ state: logState }),
					metadata: mem.stores.metadata,
					sessions: mem.stores.sessions,
				},
			});

		const fake = fakeText({ model: "fake-foundation-1" });
		const echoTool = toolDefinition({
			description: "Echo a synthetic message",
			inputSchema: z.object({ text: z.string() }),
			name: "echo_note",
		}).server(async ({ text }) => ({ echoed: text }));

		const harness = defineHarness({
			adapter: fake,
			name: TSUKAIMA_CHAT_HARNESS_NAME,
			systemPrompts: ["Synthetic test persona."],
			tools: filterToolsForSurface(
				[{ name: "echo_note", surface: "chat", tool: echoTool }],
				"chat",
			),
		});

		fake.setResponses([
			{
				text: "Running echo.",
				toolCalls: [{ input: { text: "alpha" }, name: "echo_note" }],
			},
			{
				text: "Done: alpha",
			},
		]);

		const host = createHarnessHost({
			harnesses: [harness],
			persistence: makePersistence(),
		});
		try {
			const session = await host.open(harness, { threadId: "synthetic-thread-1" });
			try {
				const result = await session.send("Ping alpha", { inputId: "input-1" });
				expect(result.text).toContain("Done: alpha");
				const transcript = await session.transcript();
				expect(transcript.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
			} finally {
				await session.close();
			}
		} finally {
			await host.close({ recoverable: true });
		}
	});

	test("constructively admits episode_search and episode_read on chat and goal while rejecting workspace/maintenance/realtime", () => {
		const epSearch = toolDefinition({
			description: "Search archived episodes",
			inputSchema: z.object({ query: z.string() }),
			name: "episode_search",
		}).server(async () => ({ hits: [] }));
		const reg: TsukaimaToolRegistration = {
			name: "memory.episode_search",
			surface: "both",
			tool: epSearch,
		};
		expect(filterToolsForSurface([reg], "chat").map((t) => t.name)).toEqual(["episode_search"]);
		expect(filterToolsForSurface([reg], "goal").map((t) => t.name)).toEqual(["episode_search"]);
		expect(filterToolsForSurface([reg], "workspace")).toEqual([]);
		expect(() => assertSurfaceToolIsolation("chat", [reg])).not.toThrow();
		expect(() => assertSurfaceToolIsolation("goal", [reg])).not.toThrow();
		expect(() => assertSurfaceToolIsolation("workspace", [reg])).toThrow(SurfaceIsolationError);
		expect(() => assertSurfaceToolIsolation("maintenance", [reg])).toThrow(SurfaceIsolationError);
		expect(() => assertSurfaceToolIsolation("realtime", [reg])).toThrow(SurfaceIsolationError);
	});
});
