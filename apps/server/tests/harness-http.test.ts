import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { createHarnessClient } from "@tanstack/ai-harness/client";
import { createSessionView, type ToolCallPart } from "@tanstack/ai-harness/view";
import type { MessageEnvelope } from "@tsukaima/contracts";
import { HARNESS_NAMES } from "@tsukaima/contracts";
import { createApp } from "../src/app.ts";
import { createLocalChat, getSession } from "../src/services/webui.ts";
import { signIn as signInViaBetterAuth } from "./test-auth.ts";

const directories: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		const cleanup = cleanups.pop();
		await cleanup?.().catch(() => undefined);
	}
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function createDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-harness-http-"));
	directories.push(directory);
	return directory;
}

const adminEnv = (directory: string): Record<string, string> => ({
	TSUKAIMA_ADMIN_PASSWORD: "correct-horse",
	TSUKAIMA_ADMIN_USERNAME: "tsukaima",
	TSUKAIMA_DATA_DIR: directory,
	TSUKAIMA_PORT: "7420",
});

const imEnvelope = (id: string, text: string): MessageEnvelope => ({
	channelId: "onebot-test",
	channelKind: "onebot-v11",
	conversationKey: { kind: "private", peerId: "user-1" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Synthetic Peer", id: "user-1", platformId: "user-1" },
	source: { messageId: id, timestampMs: Date.now() },
});

async function waitFor<T>(
	read: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 10_000,
): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for condition");
}

function appFetch(app: ReturnType<typeof createApp>["app"], cookie: string): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const headers = new Headers(input instanceof Request ? input.headers : undefined);
		if (init?.headers !== undefined) {
			new Headers(init.headers).forEach((value, key) => headers.set(key, value));
		}
		headers.set("cookie", cookie);
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const request =
			input instanceof Request
				? new Request(input, { ...init, headers })
				: new Request(url, { ...init, headers });
		return await app.handle(request);
	}) as typeof fetch;
}

describe("authenticated harness HTTP & SSE routes", () => {
	test("rejects unauthenticated requests to chat and workspace harness endpoints with 401", async () => {
		const directory = await createDirectory();
		const { app, auth, lifecycle } = createApp(adminEnv(directory));
		cleanups.push(async () => {
			auth.stop();
			await lifecycle.stop();
		});
		await lifecycle.start();
		await auth.ensureInitialized();

		const chatSnapshot = await app.handle(
			new Request("http://localhost/api/harness/chat/snapshot?threadId=missing"),
		);
		expect(chatSnapshot.status).toBe(401);

		const chatEvents = await app.handle(
			new Request("http://localhost/api/harness/chat/events?threadId=missing"),
		);
		expect(chatEvents.status).toBe(401);

		const workspaceSnapshot = await app.handle(
			new Request("http://localhost/api/harness/workspace/snapshot?threadId=missing"),
		);
		expect(workspaceSnapshot.status).toBe(401);

		const workspaceEvents = await app.handle(
			new Request("http://localhost/api/harness/workspace/events?threadId=missing"),
		);
		expect(workspaceEvents.status).toBe(401);
	});

	test("returns 503 JSON when runtime is starting or unavailable", async () => {
		const directory = await createDirectory();
		const { app, auth, lifecycle } = createApp(adminEnv(directory), {
			requireAuthForEvents: false,
		});
		cleanups.push(async () => {
			auth.stop();
			await lifecycle.stop().catch(() => undefined);
		});

		const chatResp = await app.handle(
			new Request("http://localhost/api/harness/chat/snapshot?threadId=starting"),
		);
		expect(chatResp.status).toBe(503);
		expect(await chatResp.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });

		const wsResp = await app.handle(
			new Request("http://localhost/api/harness/workspace/snapshot?threadId=starting"),
		);
		expect(wsResp.status).toBe(503);
		expect(await wsResp.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("exposes authoritative harness descriptors on SessionDetail for chat and workspace sessions", async () => {
		const directory = await createDirectory();
		const { auth, lifecycle } = createApp(adminEnv(directory));
		cleanups.push(async () => {
			auth.stop();
			await lifecycle.stop();
		});
		await lifecycle.start();

		const chat = await createLocalChat(lifecycle, {
			sessionTitle: "Harness Descriptor Chat",
			title: "Harness Descriptor Chat",
		});
		const chatDetail = await getSession(lifecycle, chat.sessionId);
		expect(chatDetail?.harness).toEqual({
			endpoint: "/api/harness/chat",
			harness: HARNESS_NAMES.chat,
			surface: "chat",
			threadId: expect.any(String),
		});

		const workspace = await lifecycle.workspace.create({
			goal: "Inspect descriptor",
			requestedBy: "test-admin",
		});
		const wsDetail = await getSession(lifecycle, workspace.sessionId);
		expect(wsDetail?.harness).toEqual({
			endpoint: "/api/harness/workspace",
			harness: HARNESS_NAMES.workspace,
			surface: "workspace",
			threadId: workspace.sessionId,
		});
	});

	test("streams live IM tool calls and text deltas to authenticated SessionView and resumes via Last-Event-ID", async () => {
		const directory = await createDirectory();
		const { app, auth, lifecycle } = createApp(adminEnv(directory));
		cleanups.push(async () => {
			auth.stop();
			await lifecycle.stop();
		});
		await lifecycle.start();
		const cookie = await signInViaBetterAuth(app, "tsukaima", "correct-horse");

		const host = lifecycle.conversationHost;
		if (host === undefined) throw new Error("Conversation host missing");
		const adapter = fakeText({ model: "fake-sse-chat" });
		adapter.setResponses([
			{
				thinking: "Checking available tools first.",
				toolCalls: [{ input: { query: "memory" }, name: "tool_search" }],
			},
			{
				text: "Synthetic IM tool result received.",
			},
		]);
		host.setAdapter(adapter);

		// Create the IM session first so we can attach a WebUI Harness view to the exact same threadId.
		const firstIngest = await lifecycle.conversationRouter.ingest(
			imEnvelope("im-seed-1", "warmup"),
		);
		await waitFor(async () => {
			const snap = await host.host
				.observe(host.chatHarness, {
					threadId: (await getSession(lifecycle, firstIngest.sessionId))?.harness?.threadId ?? "",
				})
				.then((v) => v.snapshot());
			return snap.status === "idle" && Number(snap.cursor) > 0 ? snap : undefined;
		});

		const detail = await getSession(lifecycle, firstIngest.sessionId);
		const descriptor = detail?.harness;
		expect(descriptor).toBeDefined();
		if (descriptor === undefined) throw new Error("Harness descriptor missing");

		const client = createHarnessClient({
			fetch: appFetch(app, cookie),
			threadId: descriptor.threadId,
			url: `http://localhost${descriptor.endpoint}`,
		});
		const view = createSessionView(client);
		cleanups.push(async () => {
			view.dispose();
		});
		await view.ready;

		// Queue a second IM turn from the server side while the WebUI SessionView is subscribed.
		adapter.setResponses([
			{
				thinking: "Searching tools via IM turn.",
				toolCalls: [{ input: { query: "memory" }, name: "tool_search" }],
			},
			{
				text: "Live IM response after fast tool call.",
			},
		]);
		await lifecycle.conversationRouter.ingest(imEnvelope("im-live-2", "find memory tools"));

		// Verify SessionView receives both the fast tool call (settled with result) AND the text.
		const liveAssistant = await waitFor(() => {
			const snapshot = view.store.get();
			if (snapshot.status !== "idle") return undefined;
			const found = snapshot.messages.find(
				(message) =>
					message.role === "assistant" &&
					message.parts.some(
						(part) =>
							part.type === "text" && part.text.includes("Live IM response after fast tool call."),
					),
			);
			return found?.role === "assistant" ? found : undefined;
		});

		const toolParts = liveAssistant.parts.filter(
			(part): part is ToolCallPart => part.type === "tool-call",
		);
		expect(toolParts.length).toBeGreaterThanOrEqual(1);
		expect(toolParts[0]).toMatchObject({
			name: "tool_search",
			status: "done",
		});
		expect(toolParts[0]?.result).toBeDefined();

		// Verify Last-Event-ID resumption skips earlier events and streams only newer ones.
		const snapshotBefore = await client.snapshot();
		const resumeAbort = new AbortController();
		cleanups.push(async () => {
			resumeAbort.abort();
		});
		const resumedResponse = await app.handle(
			new Request(
				`http://localhost${descriptor.endpoint}/events?threadId=${encodeURIComponent(descriptor.threadId)}`,
				{
					headers: {
						"Last-Event-ID": snapshotBefore.cursor,
						cookie,
					},
					signal: resumeAbort.signal,
				},
			),
		);
		expect(resumedResponse.status).toBe(200);
		expect(resumedResponse.headers.get("content-type")).toContain("text/event-stream");
		const reader = resumedResponse.body?.getReader();
		if (reader === undefined) throw new Error("Resumed SSE response has no body");

		// Trigger a third turn and verify the resumed SSE stream delivers events with ids > cursor.
		adapter.setResponses([{ text: "Resumed turn text." }]);
		await lifecycle.conversationRouter.ingest(imEnvelope("im-live-3", "after reconnect"));

		const decoder = new TextDecoder();
		let sseBuffer = "";
		const resumedIds: number[] = [];
		const deadline = Date.now() + 8_000;
		let sawResumedText = false;
		while (Date.now() < deadline && !sawResumedText) {
			const chunk = await Promise.race([
				reader.read(),
				Bun.sleep(1_000).then(() => ({ done: true as const, value: undefined })),
			]);
			if (chunk.done || chunk.value === undefined) continue;
			sseBuffer += decoder.decode(chunk.value, { stream: true });
			for (const line of sseBuffer.split("\n")) {
				if (line.startsWith("id:")) {
					const parsed = Number(line.slice(3).trim());
					if (Number.isFinite(parsed)) resumedIds.push(parsed);
				}
				if (line.includes("Resumed turn text.")) {
					sawResumedText = true;
				}
			}
		}
		await reader.cancel().catch(() => undefined);
		resumeAbort.abort();

		expect(sawResumedText).toBe(true);
		expect(resumedIds.length).toBeGreaterThan(0);
		for (const id of resumedIds) {
			expect(id).toBeGreaterThan(Number(snapshotBefore.cursor));
		}
	}, 20_000);
});
