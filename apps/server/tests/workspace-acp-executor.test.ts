import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { LiveRunSnapshot } from "@tsukaima/core";
import { createFakeModel } from "@tsukaima/core";
import { messages } from "@tsukaima/db";
import type { PluginModelProvider, PluginWorkspaceTurnRequest } from "@tsukaima/sdk";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk/model-capabilities";
import { loadConfig } from "../src/config.ts";
import { TsukaimaLifecycle } from "../src/lifecycle.ts";
import { createLocalChat } from "../src/services/webui.ts";

const MOCK_ACP_AGENT = new URL(
	"../../../plugins/acp/src/fixtures/mock-acp-agent.ts",
	import.meta.url,
).pathname;

const directories: string[] = [];
const lifecycles: TsukaimaLifecycle[] = [];

afterEach(async () => {
	await Promise.all(
		lifecycles.splice(0).map((lifecycle) => lifecycle.stop().catch(() => undefined)),
	);
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
});

async function createFixtureRepo(root: string): Promise<string> {
	const repo = join(root, "repo");
	await mkdir(join(repo, "src"), { recursive: true });
	await writeFile(join(repo, "README.md"), "# Synthetic ACP workspace fixture\n");
	await writeFile(join(repo, "src", "index.ts"), "export const ok = true;\n");
	const git = (args: readonly string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", ...args],
			{ cwd: repo },
		);
	git(["init", "-b", "main"]);
	git(["add", "."]);
	git(["commit", "-m", "initial"]);
	return repo;
}

async function startLifecycle() {
	const root = await mkdtemp(join(tmpdir(), "tsukaima-acp-workspace-"));
	directories.push(root);
	const repo = await createFixtureRepo(root);
	const dataDir = join(root, "data");
	const lifecycle = new TsukaimaLifecycle(
		loadConfig({
			TSUKAIMA_DATA_DIR: dataDir,
			TSUKAIMA_PORT: "7441",
			TSUKAIMA_REPOSITORY_ROOT: repo,
		}),
		{
			env: {},
			model: createFakeModel({ responses: ["main chat ok"] }),
		},
	);
	lifecycles.push(lifecycle);
	await lifecycle.start();
	return { dataDir, lifecycle, repo, root };
}

async function waitFor<T>(
	read: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 15_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(25);
	}
	throw new Error("Timed out waiting for workspace condition");
}

describe("ACP workspace executor integration", () => {
	test("sandbox_spawn with pure-media ACP executor generates image artifacts and notifies parent chat", async () => {
		const { lifecycle } = await startLifecycle();
		const observedRequests: PluginWorkspaceTurnRequest[] = [];
		const disposedKeys: string[] = [];
		const liveSnapshots: LiveRunSnapshot[] = [];

		lifecycle.hooks.on("agent.activity", (payload) => {
			liveSnapshots.push(payload as LiveRunSnapshot);
		});

		const mockAcpProvider: PluginModelProvider = {
			id: "acp:synthetic-art",
			isConfigured: () => true,
			listModels: () => [
				{
					capabilities: [MODEL_CAPABILITIES.imageGenerate, MODEL_CAPABILITIES.imageEdit],
					contextWindow: 128_000,
					id: "synthetic-art-media",
					input: ["text", "image"],
					maxOutputTokens: 8_192,
					name: "Synthetic Art ACP",
					output: ["image"],
				},
			],
			createPort: () => {
				throw new Error("Pure-media ACP workspace should not construct a chat Pi ModelPort");
			},
			disposeWorkspaceSession: (sessionKey) => {
				disposedKeys.push(sessionKey);
			},
			runWorkspaceTurn: async (request) => {
				observedRequests.push(request);
				request.onEvent?.({ delta: "Planning synthetic image...", type: "thinking_delta" });
				request.onEvent?.({
					argumentsText: '{"path":"output/preview.png"}',
					callId: "acp-call-1",
					toolName: "generate_asset",
					type: "tool_start",
				});
				request.onEvent?.({
					callId: "acp-call-1",
					output: "rendered 1 image",
					type: "tool_end",
				});
				request.onEvent?.({ delta: "Generated synthetic artwork.", type: "text_delta" });

				// Verify sandbox toolHandlers enforce inputs/ read-only and traversal rejection
				await expect(
					request.toolHandlers?.writeTextFile?.({
						content: "bad",
						path: "inputs/overwrite.txt",
					}),
				).rejects.toThrow("read-only");
				await expect(
					request.toolHandlers?.readTextFile?.({
						path: "../outside.txt",
					}),
				).rejects.toThrow();
				expect(
					await request.toolHandlers?.authorizePermission?.({
						kind: "edit",
						path: "inputs/ref.png",
					}),
				).toBe(false);
				expect(
					await request.toolHandlers?.authorizePermission?.({
						kind: "edit",
						path: "output/note.txt",
					}),
				).toBe(true);
				await request.toolHandlers?.writeTextFile?.({
					content: "note",
					path: "output/note.txt",
				});

				return {
					aborted: false,
					assistantText: "Generated synthetic artwork.",
					images: [
						{
							bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]),
							fileName: "generated.png",
							mimeType: "image/png",
						},
					],
					modelId: "synthetic-art-media",
					providerId: "acp:synthetic-art",
					stopReason: "end_turn",
					toolCalls: 1,
					toolErrors: 0,
				};
			},
		};
		const unregister = lifecycle.pluginHost.registerModelProvider("acp", mockAcpProvider);

		try {
			const parent = await createLocalChat(lifecycle, {
				sessionTitle: "Art chat",
				title: "Admin chat",
			});
			const database = lifecycle.domainDatabase!;
			// Stage a reference image in the parent chat
			const storedInput = await lifecycle.media.store({
				bytes: new Uint8Array([137, 80, 78, 71, 9, 8, 7]),
				kind: "image",
				mimeType: "image/png",
				source: "channel",
			});
			await database.insert(messages).values({
				chatObjectId: parent.chatId,
				contentText: "Draw based on this",
				conversationId: parent.sessionId,
				direction: "inbound",
				id: crypto.randomUUID(),
				ingestedAt: new Date().toISOString(),
				kind: "webui",
				occurredAt: new Date().toISOString(),
				partsJson: JSON.stringify([
					{
						fileName: "ref.png",
						mediaId: storedInput.id,
						mimeType: "image/png",
						sizeBytes: storedInput.sizeBytes,
						type: "image",
					},
				]),
				senderDisplayName: "Admin",
				senderExternalId: "webui-admin",
				updatedAt: new Date().toISOString(),
			});

			// Verify turn context surfaces ACP workspace executor hints to parent chat
			const parentDurable = await lifecycle.conversationPolicy.resolveConversationId({
				conversationId: parent.sessionId,
			});
			const sessionRows = await database.query?.conversations?.findFirst?.({
				where: (table, ops) => ops.eq(table.id, parent.sessionId),
			});
			const hints = await lifecycle.contextProvider.renderTurnContext({
				conversationId: sessionRows!.durableConversationId,
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(hints.some((section) => section.key === "workspace-models")).toBe(true);
			expect(hints.find((section) => section.key === "workspace-models")?.text).toContain(
				'modelProvider="acp:synthetic-art"',
			);
			void parentDurable;

			const spawned = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
				goal: "Generate a stylized illustration in output/.",
				mediaIds: [storedInput.id],
				model: { providerId: "acp:synthetic-art" },
				workspaceKind: "sandbox",
			});
			expect(spawned.workspaceKind).toBe("sandbox");

			const parentNotification = await waitFor(async () => {
				const rows = await database
					.select()
					.from(messages)
					.where(eq(messages.conversationId, parent.sessionId));
				return rows.find(
					(row) =>
						row.direction === "system" &&
						(row.contentText ?? "").includes("[Sandbox workspace finished]"),
				);
			});

			expect(observedRequests).toHaveLength(1);
			expect(observedRequests[0]?.workspaceKind).toBe("sandbox");
			expect(observedRequests[0]?.referenceImages).toHaveLength(1);
			expect(parentNotification.contentText).toContain("generated.png");
			expect(parentNotification.contentText).toContain("mediaId=");
			expect(
				liveSnapshots.some(
					(snapshot) =>
						snapshot.partialThinking?.includes("Planning synthetic image") === true ||
						snapshot.tools.some((tool) => tool.toolName === "generate_asset"),
				),
			).toBe(true);

			const status = await lifecycle.workspace.status({ sessionId: spawned.sessionId });
			const outputFiles = status.outputFiles as Array<{ fileName: string; mediaId: string }>;
			expect(outputFiles.some((file) => file.fileName === "generated.png")).toBe(true);
			expect(outputFiles.some((file) => file.fileName === "note.txt")).toBe(true);

			await lifecycle.workspaceNative.dispose();
			expect(disposedKeys).toContain(spawned.sessionId);
		} finally {
			unregister();
		}
	});

	test("coding workspace with ACP executor enforces allowlist, supports steer/follow-up, and abort", async () => {
		const { lifecycle } = await startLifecycle();
		let releaseTurn: (() => void) | undefined;
		let abortCount = 0;
		const prompts: string[] = [];

		const mockCodingAcp: PluginModelProvider = {
			id: "acp:synthetic-coder",
			isConfigured: () => true,
			listModels: () => [
				{
					capabilities: [MODEL_CAPABILITIES.basicChat, MODEL_CAPABILITIES.toolUse, "coding"],
					contextWindow: 128_000,
					id: "coder-1",
					input: ["text"],
					maxOutputTokens: 8_192,
					name: "Synthetic Coder ACP",
					output: ["text"],
				},
			],
			createPort: () => {
				throw new Error("Coding ACP workspace should not construct a chat Pi ModelPort");
			},
			runWorkspaceTurn: async (request) => {
				prompts.push(request.prompt);
				if (request.prompt.includes("WAIT_FOR_ABORT")) {
					return await new Promise((resolve) => {
						request.signal?.addEventListener(
							"abort",
							() => {
								abortCount += 1;
								resolve({
									aborted: true,
									assistantText: "Cancelled.",
									modelId: "coder-1",
									providerId: "acp:synthetic-coder",
									stopReason: "cancelled",
								});
							},
							{ once: true },
						);
						releaseTurn = () =>
							resolve({
								aborted: false,
								assistantText: "Finished without abort.",
								modelId: "coder-1",
								providerId: "acp:synthetic-coder",
								stopReason: "end_turn",
							});
					});
				}
				await request.toolHandlers?.writeTextFile?.({
					content: "export const ok = 'updated';\n",
					path: "src/index.ts",
				});
				await expect(
					request.toolHandlers?.writeTextFile?.({
						content: "secret",
						path: ".git/config",
					}),
				).rejects.toThrow();
				const readBack = await request.toolHandlers?.readTextFile?.({ path: "src/index.ts" });
				expect(readBack?.content).toContain("updated");
				return {
					aborted: false,
					assistantText: `Completed: ${request.prompt}`,
					modelId: "coder-1",
					providerId: "acp:synthetic-coder",
					stopReason: "end_turn",
				};
			},
		};
		const unregister = lifecycle.pluginHost.registerModelProvider("acp", mockCodingAcp);

		try {
			const parent = await createLocalChat(lifecycle, {
				sessionTitle: "Coding chat",
				title: "Admin chat",
			});
			const workspace = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
				goal: "Update src/index.ts using ACP.",
				model: { modelId: "coder-1", providerId: "acp:synthetic-coder" },
			});

			const status = await waitFor(async () => {
				const snapshot = await lifecycle.workspace.status({ sessionId: workspace.sessionId });
				return snapshot.running === false && typeof snapshot.latestReply === "string"
					? snapshot
					: undefined;
			});
			expect(String(status.latestReply)).toContain("Completed:");
			const worktreePath = String(status.worktreePath);
			expect(await readFile(join(worktreePath, "src", "index.ts"), "utf8")).toContain("updated");

			// Test abort path on a long-running ACP turn + queued steer turn
			await lifecycle.workspace.sendToWorkspace({
				deliveryMode: "follow-up",
				sessionId: workspace.sessionId,
				text: "WAIT_FOR_ABORT",
			});
			await waitFor(() => (releaseTurn !== undefined ? true : undefined));
			// Steer on turn-based ACP executor queues safely instead of throwing
			await lifecycle.workspace.sendToWorkspace({
				deliveryMode: "steer",
				sessionId: workspace.sessionId,
				text: "Follow up after wait",
			});
			expect(await lifecycle.workspaceNative.abort(workspace.sessionId)).toBe(true);

			await waitFor(() =>
				prompts.some((prompt) => prompt.includes("Follow up after wait")) ? true : undefined,
			);
			expect(abortCount).toBe(1);
		} finally {
			releaseTurn?.();
			unregister();
		}
	});

	test("end-to-end sandbox workspace executes real stdio ACP plugin fixture for image generation", async () => {
		const { lifecycle } = await startLifecycle();
		await lifecycle.updatePluginConfig("acp", {
			profiles: [
				{
					args: [MOCK_ACP_AGENT],
					command: process.execPath,
					enableAsModelProvider: false,
					enabled: true,
					id: "stdio-media",
					models: [],
					preset: "custom",
					supportsImageGeneration: true,
				},
			],
		});
		const parent = await createLocalChat(lifecycle, {
			sessionTitle: "Stdio ACP Art",
			title: "Admin chat",
		});
		const spawned = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
			goal: "Render a synthetic image [trigger-image]",
			model: { modelId: "stdio-media-media", providerId: "acp:stdio-media" },
			workspaceKind: "sandbox",
		});

		const database = lifecycle.domainDatabase!;
		const parentNotification = await waitFor(async () => {
			const rows = await database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, parent.sessionId));
			return rows.find(
				(row) =>
					row.direction === "system" &&
					(row.contentText ?? "").includes("[Sandbox workspace finished]"),
			);
		});
		expect(parentNotification.contentText).toContain("mediaId=");
		const status = await lifecycle.workspace.status({ sessionId: spawned.sessionId });
		const outputFiles = status.outputFiles as Array<{ fileName: string; mediaId: string }>;
		expect(outputFiles.length).toBeGreaterThanOrEqual(1);
	});
});
