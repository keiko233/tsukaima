import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import type { HarnessPersistence } from "@tanstack/ai-harness";
import { memoryLogState, memoryLogStore, memoryPersistence } from "@tanstack/ai-persistence";
import { z } from "zod";
import { createHostSandbox } from "@tsukaima/coding";
import {
	chatObjects,
	codingTasks,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { MediaService } from "../src/services/media-service.ts";
import { PromptHookService } from "../src/services/prompt-hooks.ts";
import { SessionMessagingService } from "../src/services/session-messaging.ts";
import {
	buildWorkspaceUserInput,
	UnknownMediaError,
	validateMessagePartsMedia,
} from "../src/services/workspace-media.ts";
import { WorkspaceNativeRunner } from "../src/services/workspace-native-runner.ts";
import { WorkspaceReferenceService } from "../src/services/workspace-references.ts";
import { WorkspaceTodoService } from "../src/services/workspace-todos.ts";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 4_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value !== undefined) return value;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function makeSharedPersistence(): HarnessPersistence {
	const state = memoryLogState();
	const base = memoryPersistence();
	return {
		...base,
		stores: { ...base.stores, log: memoryLogStore({ state }) },
	} as HarnessPersistence;
}

function withImageModality<T extends object>(
	adapter: T,
): T & { readonly inputModalities: readonly ("text" | "image")[] } {
	return Object.assign(adapter, { inputModalities: ["text", "image"] as const });
}

function captureMessages(adapter: ReturnType<typeof fakeText>) {
	const seen: unknown[][] = [];
	const orig = adapter.chatStream.bind(adapter);
	adapter.chatStream = (opts: Parameters<typeof adapter.chatStream>[0]) => {
		seen.push([...(opts.messages ?? [])]);
		return orig(opts);
	};
	return seen;
}

async function makeFixture(prefix: string) {
	const root = await fs.mkdtemp(join(tmpdir(), prefix));
	directories.push(root);
	const database: TsukaimaDatabase = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	const media = new MediaService({
		blobsDir: join(root, "blobs"),
		database: () => database,
	});
	const repoPath = join(root, "repo");
	const worktreePath = join(root, "worktrees", "task-att-1");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.mkdir(join(worktreePath, "src"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "index.ts"), "export const x = 1;\n");
	await fs.writeFile(join(worktreePath, "src", "index.ts"), "export const x = 1;\n");
	execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
	execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", "add", "."],
		{ cwd: repoPath },
	);
	execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", "commit", "-m", "init"],
		{ cwd: repoPath },
	);

	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const sessionId = "ws-att-1";
	const taskId = "task-att-1";
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-att-1",
		kind: "workspace",
		title: "Attachment workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-att-1",
		createdAt: now,
		durableConversationId: "durable-att-1",
		id: sessionId,
		isReceiving: 1,
		kind: "workspace",
		title: "Attachment workspace",
		updatedAt: now,
	});
	await database.insert(codingTasks).values({
		baseRef: "HEAD",
		constraintsJson: JSON.stringify({
			allowedCommands: ["echo"],
			pathAllowlist: ["src"],
		}),
		createdAtMs: nowMs,
		goal: "Inspect attachment",
		id: taskId,
		mode: "maintenance",
		sourceConversationId: sessionId,
		status: "in_progress",
		updatedAtMs: nowMs,
		worktreePath,
	});
	await database.insert(workspaceSessions).values({
		baseRef: "HEAD",
		chatObjectId: "chat-att-1",
		createdAtMs: nowMs,
		goal: "Inspect attachment",
		id: sessionId,
		mode: "maintenance",
		repositoryRoot: repoPath,
		tagsJson: "[]",
		taskId,
		updatedAtMs: nowMs,
		workspaceKind: "coding",
	});
	return { database, media, repoPath, root, sessionId, taskId, worktreePath };
}

function makeRunner(input: {
	readonly adapter: ReturnType<typeof fakeText>;
	readonly additionalTools?: readonly unknown[];
	readonly database: TsukaimaDatabase;
	readonly media: MediaService;
	readonly persistence: HarnessPersistence;
	readonly repoPath: string;
	readonly root: string;
	readonly worktreePath: string;
}) {
	return new WorkspaceNativeRunner({
		agentDirRoot: join(input.root, "agents"),
		...(input.additionalTools === undefined
			? {}
			: { additionalTools: input.additionalTools as never }),
		authorizeCoding: async () => true,
		authorizeMaintenance: async () => true,
		authorizeSandbox: async () => true,
		database: () => input.database,
		emitAfterReply: () => undefined,
		ensureWorktree: async () => ({
			analysisOnly: false,
			baseRef: "HEAD",
			constraints: { allowedCommands: ["echo"], pathAllowlist: ["src"] },
			path: input.worktreePath,
		}),
		executor: createHostSandbox({
			repositoryPath: input.repoPath,
			worktreeRoot: join(input.root, "worktrees"),
		}),
		gitIdentity: () => ({ email: "test@tsukaima.invalid", name: "Test Bot" }),
		logger: createLogger({ level: "error" }),
		media: input.media,
		onLiveRun: () => undefined,
		persistence: input.persistence,
		references: new WorkspaceReferenceService({ database: () => input.database }),
		repositoryRoot: input.repoPath,
		resolveAdapter: async () => input.adapter,
		resolveAgentSettings: async () => ({
			model: { modelId: input.adapter.model, providerId: input.adapter.name },
			thinkingLevel: null,
		}),
		sandboxExecutor: async () => ({
			id: "test-isolated",
			isolated: true,
			exec: async () => {
				throw new Error("unused");
			},
		}),
		sandboxPrompt: () => "Synthetic sandbox prompt.",
		sandboxRoot: join(input.root, "sandboxes"),
		sessionDirRoot: join(input.root, "sessions"),
		taskPrompt: () => "Synthetic task prompt.",
		todos: new WorkspaceTodoService({ database: () => input.database }),
		worktreeRoot: join(input.root, "worktrees"),
	});
}

describe("workspace attachments", () => {
	test("refuses unknown mediaId before persisting or dispatching anything", async () => {
		const fx = await makeFixture("tsukaima-att-refuse-");
		let dispatched = 0;
		const hooks = new PromptHookService({
			database: () => fx.database,
			logger: createLogger({ level: "error" }),
		});
		const messaging = new SessionMessagingService({
			database: () => fx.database,
			dispatchWorkspace: async () => {
				dispatched += 1;
			},
			hooks,
			host: () => ({}) as never,
			logger: createLogger({ level: "error" }),
			media: fx.media,
			policy: { ensureHostPolicy: async () => undefined },
		});
		try {
			await expect(
				validateMessagePartsMedia(fx.media, [{ mediaId: "missing-id", type: "image" }]),
			).rejects.toBeInstanceOf(UnknownMediaError);

			await expect(
				messaging.sendAgentMessage({
					messageId: "should-not-exist",
					parts: [
						{ text: "Look at this", type: "text" },
						{ mediaId: "no-such-media", type: "image" },
					],
					sessionId: fx.sessionId,
					source: "webui",
					text: "Look at this",
				}),
			).rejects.toBeInstanceOf(UnknownMediaError);

			expect(dispatched).toBe(0);
			const rows = await fx.database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, fx.sessionId));
			expect(rows).toHaveLength(0);
		} finally {
			fx.database.$client.close();
		}
	});

	test("references non-image kinds and text-only images as text without dropping them", async () => {
		const fx = await makeFixture("tsukaima-att-text-");
		try {
			const image = await fx.media.store({
				bytes: PNG_1X1,
				kind: "image",
				mimeType: "image/png",
				source: "webui",
			});
			const file = await fx.media.store({
				bytes: Buffer.from("hello file"),
				kind: "file",
				mimeType: "text/plain",
				source: "webui",
			});
			const audio = await fx.media.store({
				bytes: Buffer.from("fake-audio"),
				kind: "audio",
				mimeType: "audio/ogg",
				source: "webui",
			});

			const textOnly = await buildWorkspaceUserInput({
				adapter: { inputModalities: ["text"] },
				media: fx.media,
				parts: [
					{ text: "Check all attachments", type: "text" },
					{ mediaId: image.id, mimeType: "image/png", type: "image" },
					{ fileName: "notes.txt", mediaId: file.id, mimeType: "text/plain", type: "file" },
					{ durationMs: 4000, mediaId: audio.id, mimeType: "audio/ogg", type: "audio" },
				],
				text: "Check all attachments",
			});
			expect(typeof textOnly).toBe("string");
			expect(textOnly).toContain(`[image mediaId=${image.id} mime=image/png]`);
			expect(textOnly).toContain(`[file: notes.txt mediaId=${file.id} mime=text/plain]`);
			expect(textOnly).toContain(`[audio mediaId=${audio.id} mime=audio/ogg duration=4s]`);
		} finally {
			fx.database.$client.close();
		}
	});

	test("delivers inline images on immediate, queued, and restart-replayed workspace turns", async () => {
		const fx = await makeFixture("tsukaima-att-flow-");
		const persistence = makeSharedPersistence();
		const entered = deferred<void>();
		const gate = deferred<void>();
		const holdTool = toolDefinition({
			description: "Hold the first turn open.",
			inputSchema: z.object({}),
			name: "hold_att",
		}).server(async () => {
			entered.resolve();
			await gate.promise;
			return { ok: true };
		});

		const firstAdapter = withImageModality(fakeText());
		const seenFirst = captureMessages(firstAdapter);
		firstAdapter.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_att" }] },
			{ text: "first-done" },
			{ text: "queued-done" },
		]);
		const firstRunner = makeRunner({
			adapter: firstAdapter,
			additionalTools: [holdTool],
			database: fx.database,
			media: fx.media,
			persistence,
			repoPath: fx.repoPath,
			root: fx.root,
			worktreePath: fx.worktreePath,
		});
		const hooks = new PromptHookService({
			database: () => fx.database,
			logger: createLogger({ level: "error" }),
		});
		const messaging = new SessionMessagingService({
			database: () => fx.database,
			dispatchWorkspace: (input) => firstRunner.dispatch(input),
			hooks,
			host: () => ({}) as never,
			logger: createLogger({ level: "error" }),
			media: fx.media,
			policy: { ensureHostPolicy: async () => undefined },
			workspaceQueue: {
				cancel: (id, msgId) => firstRunner.cancelQueuedMessage(id, msgId),
				isRunning: (id) => firstRunner.isRunning(id),
				list: (id) => firstRunner.listQueue(id),
				promote: (id, msgId) => firstRunner.promoteQueuedMessage(id, msgId),
			},
		});

		try {
			const img = await fx.media.store({
				bytes: PNG_1X1,
				kind: "image",
				mimeType: "image/png",
				source: "webui",
			});
			const doc = await fx.media.store({
				bytes: Buffer.from("spec"),
				kind: "file",
				mimeType: "text/plain",
				source: "webui",
			});

			await messaging.sendAgentMessage({
				deliveryMode: "steer",
				messageId: "att-msg-1",
				parts: [
					{ text: "First image turn", type: "text" },
					{ mediaId: img.id, mimeType: "image/png", type: "image" },
					{ fileName: "spec.txt", mediaId: doc.id, mimeType: "text/plain", type: "file" },
				],
				sessionId: fx.sessionId,
				source: "webui",
				text: "First image turn",
			});
			await entered.promise;

			// Queue a second attachment message while the first is still running.
			await messaging.sendAgentMessage({
				deliveryMode: "follow-up",
				messageId: "att-msg-2",
				parts: [
					{ text: "Queued image turn", type: "text" },
					{ mediaId: img.id, mimeType: "image/png", type: "image" },
				],
				sessionId: fx.sessionId,
				source: "webui",
				text: "Queued image turn",
			});

			await waitFor(async () =>
				(await messaging.listQueue(fx.sessionId)).items.length === 1 ? true : undefined,
			);
			gate.resolve();
			await waitFor(() => (firstAdapter.state.callCount >= 3 ? true : undefined));

			const serializedFirst = JSON.stringify(seenFirst[0] ?? []);
			expect(serializedFirst).toContain(`mediaId=${img.id}`);
			expect(serializedFirst).toContain(`[file: spec.txt mediaId=${doc.id} mime=text/plain]`);
			expect(serializedFirst).toContain('"type":"image"');

			const serializedQueued = JSON.stringify(seenFirst[2] ?? []);
			expect(serializedQueued).toContain("Queued image turn");
			expect(serializedQueued).toContain('"type":"image"');
		} finally {
			gate.resolve();
			await firstRunner.close({ recoverable: false });
		}

		// Restart replay: queued image message sent before recoverable close keeps its inline image.
		const restartPersistence = makeSharedPersistence();
		const rEntered = deferred<void>();
		const rGate = deferred<void>();
		const rHold = toolDefinition({
			description: "Hold open for restart.",
			inputSchema: z.object({}),
			name: "hold_att_r",
		}).server(async () => {
			rEntered.resolve();
			await rGate.promise;
			return { ok: true };
		});
		const preRestart = withImageModality(fakeText());
		preRestart.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_att_r" }] },
			{ text: "unsettled" },
		]);
		const runnerA = makeRunner({
			adapter: preRestart,
			additionalTools: [rHold],
			database: fx.database,
			media: fx.media,
			persistence: restartPersistence,
			repoPath: fx.repoPath,
			root: fx.root,
			worktreePath: fx.worktreePath,
		});
		const postRestart = withImageModality(fakeText());
		const seenRestart = captureMessages(postRestart);
		postRestart.setResponses([{ text: "replayed-1" }, { text: "replayed-2" }]);
		const runnerB = makeRunner({
			adapter: postRestart,
			database: fx.database,
			media: fx.media,
			persistence: restartPersistence,
			repoPath: fx.repoPath,
			root: fx.root,
			worktreePath: fx.worktreePath,
		});
		try {
			const img = await fx.media.store({
				bytes: PNG_1X1,
				kind: "image",
				mimeType: "image/png",
				source: "webui",
			});
			await runnerA.dispatch({
				deliveryMode: "steer",
				messageId: "att-r-1",
				parts: [
					{ text: "Restart image", type: "text" },
					{ mediaId: img.id, mimeType: "image/png", type: "image" },
				],
				sessionId: fx.sessionId,
				text: "Restart image",
			});
			await rEntered.promise;
			const closing = runnerA.close({ recoverable: true });
			await Bun.sleep(30);
			rGate.resolve();
			await closing;

			await runnerB.dispatch({
				deliveryMode: "follow-up",
				messageId: "att-r-2",
				sessionId: fx.sessionId,
				text: "After restart",
			});
			await waitFor(() => (postRestart.state.callCount >= 1 ? true : undefined));
			const serializedRestart = JSON.stringify(seenRestart[0] ?? []);
			expect(serializedRestart).toContain(`mediaId=${img.id}`);
			expect(serializedRestart).toContain('"type":"image"');
		} finally {
			rGate.resolve();
			await runnerB.close({ recoverable: false });
			fx.database.$client.close();
		}
	});
});
