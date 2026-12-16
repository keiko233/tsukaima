import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationRunSegments, conversations, messages as messagesTable } from "@tsukaima/db";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import {
	createLocalChat,
	getSession,
	getSessionContextStats,
	listMessagePage,
	listRunSteps,
} from "../src/services/webui.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function startLifecycle(directory: string) {
	const { lifecycle } = createApp({
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7422",
		TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7423",
	});
	await lifecycle.start();
	return lifecycle;
}

async function createLifecycle() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-webui-perf-"));
	directories.push(directory);
	return { directory, lifecycle: await startLifecycle(directory) };
}

describe("WebUI read-path performance guarantees", () => {
	test("getSession, listMessagePage, and getSessionContextStats do not call openSession on cold read paths", async () => {
		const { directory, lifecycle: seedLifecycle } = await createLifecycle();
		let sessionId: string;
		try {
			const created = await createLocalChat(seedLifecycle, {
				sessionTitle: "Main",
				title: "Perf test",
			});
			sessionId = created.sessionId;
			const db = seedLifecycle.domainDatabase;
			if (db === undefined) throw new Error("Database unavailable");

			// Persist a ready baseline directly in conversations.baseline_json and seed messages
			const readyBaseline = {
				error: null,
				method: "llm",
				sourceSessionId: "prev-session",
				sourceSessionTitle: "Yesterday",
				status: "ready",
				summaryChars: 34,
				summaryText: "Persisted baseline summary from DB",
				updatedAt: "2026-01-01T00:00:00.000Z",
			};
			await db
				.update(conversations)
				.set({ baselineJson: JSON.stringify(readyBaseline) })
				.where(eq(conversations.id, sessionId));

			await db.insert(messagesTable).values({
				contentText: "hello world",
				conversationId: sessionId,
				deliveryStatus: "sent",
				direction: "inbound",
				id: "m-1",
				kind: "webui",
				occurredAt: "2026-01-01T00:00:00.000Z",
				partsJson: JSON.stringify([{ text: "hello world", type: "text" }]),
				senderDisplayName: "Tester",
				senderExternalId: "tester",
				seq: 1,
				triggerClassification: "direct",
			});
		} finally {
			await seedLifecycle.stop();
		}

		// Restart against the same SQLite directory so the conversation session is cold (not cached in memory)
		const lifecycle = await startLifecycle(directory);
		try {
			let openCalls = 0;
			const hostAny = lifecycle.conversationHost as unknown as {
				harnessHost?: { open: (...args: unknown[]) => unknown };
			};
			if (hostAny.harnessHost !== undefined) {
				const origOpen = hostAny.harnessHost.open.bind(hostAny.harnessHost);
				hostAny.harnessHost.open = (...args: unknown[]) => {
					openCalls += 1;
					return origOpen(...args);
				};
			}

			const session = await getSession(lifecycle, sessionId);
			expect(session).not.toBeNull();
			expect(session?.baseline?.status).toBe("ready");
			expect(session?.baseline?.summaryText).toBe("Persisted baseline summary from DB");

			const page = await listMessagePage(lifecycle, { limit: 40, sessionId });
			expect(page.messages).toHaveLength(1);

			const stats = await getSessionContextStats(lifecycle, sessionId);
			expect(stats).not.toBeNull();
			expect(stats?.baseline?.summaryText).toBe("Persisted baseline summary from DB");
			expect(stats?.messageCount).toBeGreaterThanOrEqual(1);

			expect(openCalls).toBe(0);
		} finally {
			await lifecycle.stop();
		}
	});

	test("listMessagePage returns bounded runSegment headers without rounds_json and listRunSteps lazy-loads full rounds", async () => {
		const { lifecycle } = await createLifecycle();
		try {
			const created = await createLocalChat(lifecycle, {
				sessionTitle: "Main",
				title: "Lazy rounds test",
			});
			const { sessionId } = created;
			const db = lifecycle.domainDatabase;
			if (db === undefined) throw new Error("Database unavailable");

			const started = await lifecycle.conversationRuns.startRun({
				conversationId: sessionId,
				triggerKind: "initial",
			});
			const largeThinking = "reasoning-token ".repeat(500);
			const rounds = [
				{
					durationMs: 120,
					intermediateText: "Checking tool output...",
					model: { modelId: "test-model", providerId: "test-provider" },
					roundIndex: 0,
					stopReason: "toolUse" as const,
					thinking: largeThinking,
					toolCalls: [
						{
							argumentsText: '{"q":"perf"}',
							callId: "call-1",
							isError: false,
							output: "tool-result-payload",
							status: "done" as const,
							toolName: "search_docs",
						},
					],
				},
				{
					durationMs: 80,
					intermediateText: "",
					model: { modelId: "test-model", providerId: "test-provider" },
					roundIndex: 1,
					stopReason: "stop" as const,
					thinking: "Final synthesis",
					toolCalls: [],
				},
			];
			await db.insert(messagesTable).values({
				contentText: "Done!",
				conversationId: sessionId,
				deliveryStatus: "sent",
				direction: "outbound",
				id: "m-out-1",
				kind: "webui",
				occurredAt: "2026-01-01T00:00:05.000Z",
				partsJson: JSON.stringify([{ text: "Done!", type: "text" }]),
				runId: started.run.id,
				segmentIndex: 0,
				senderDisplayName: "Assistant",
				senderExternalId: "assistant",
				seq: 2,
				triggerClassification: "direct",
			});
			await db
				.update(conversationRunSegments)
				.set({
					finalMessageId: "m-out-1",
					roundsJson: JSON.stringify(rounds),
					status: "completed",
				})
				.where(eq(conversationRunSegments.id, started.segment.id));

			const page = await listMessagePage(lifecycle, { limit: 40, sessionId });
			expect(page.runSegments).toHaveLength(1);
			const header = page.runSegments[0];
			expect(header?.id).toBe(started.segment.id);
			expect(header?.roundCount).toBe(2);
			expect(header?.roundsLoaded).toBe(false);
			expect(header?.rounds).toEqual([]);
			expect(JSON.stringify(page)).not.toContain("tool-result-payload");

			const detail = await listRunSteps(lifecycle, {
				runSegmentId: started.segment.id,
				sessionId,
			});
			expect(detail.steps.some((step) => step.kind === "thinking")).toBe(true);
			expect(
				detail.steps.some((step) => step.kind === "tool" && step.output === "tool-result-payload"),
			).toBe(true);
		} finally {
			await lifecycle.stop();
		}
	});
});
