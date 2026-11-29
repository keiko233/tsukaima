import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginLogger, PluginModelPort } from "@tsukaima/sdk";
import { createAcpModel, type ResolvedAcpProfile } from "./config.ts";
import {
	AcpProcessManager,
	type AcpClientInitializeParams,
	type AcpClientSessionHandlers,
	type AcpManagedClient,
	type AcpNewSessionInfo,
	type AcpNewSessionParams,
	type AcpPromptParams,
	type AcpSetModelParams,
	type AcpSpawnSpec,
} from "./process-manager.ts";
import {
	connectAcpStdio,
	type AcpClient,
	type AcpClientHandlers,
	type AcpSessionUpdate,
} from "./protocol.ts";
import { createAcpModelProvider, type AcpModelProvider } from "./provider.ts";

const FIXTURE_PATH = new URL("./fixtures/mock-acp-agent.ts", import.meta.url).pathname;

const silentLogger: PluginLogger = {
	debug() {},
	error() {},
	info() {},
	trace() {},
	warn() {},
};

const directories: string[] = [];
const managers: AcpProcessManager[] = [];

afterEach(async () => {
	await Promise.all(managers.splice(0).map(async (manager) => await manager.disposeAll()));
	await Promise.all(
		directories
			.splice(0)
			.map(async (directory) => await rm(directory, { force: true, recursive: true })),
	);
});

function createProfile(overrides: Partial<ResolvedAcpProfile> = {}): ResolvedAcpProfile {
	const models = overrides.models ?? [createAcpModel("workspace-model", { enabled: true })];
	return {
		allowedCapabilityChat: false,
		args: ["--stdio"],
		command: "synthetic-acp",
		enableAsModelProvider: true,
		enabled: true,
		enabledModels: models.filter((model) => model.enabled),
		env: {},
		id: "synthetic-workspace",
		idleTtlMs: 60_000,
		models,
		preset: "custom",
		providerId: "acp:synthetic-workspace",
		requestTimeoutMs: 30_000,
		supportsCapabilityTool: false,
		supportsImageGeneration: false,
		supportsVideoGeneration: false,
		toolBridgeMode: "disabled",
		...overrides,
	};
}

async function createTempDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	directories.push(directory);
	return directory;
}

interface PromptContext {
	readonly cwd: string;
	readonly emit: (update: AcpSessionUpdate) => void;
	readonly handlers: AcpClientSessionHandlers;
	readonly params: AcpPromptParams & {
		readonly onUpdate?: (update: AcpSessionUpdate) => void;
		readonly signal?: AbortSignal;
	};
	readonly protocolHandlers: AcpClientHandlers;
	readonly sessionId: string;
	readonly text: string;
}

type PromptBehavior = (
	context: PromptContext,
) => Promise<{ readonly stopReason?: string } | void> | { readonly stopReason?: string } | void;

class FakeWorkspaceClient implements AcpManagedClient {
	closed = false;
	initializeCalls = 0;
	initializeParams: AcpClientInitializeParams[] = [];
	modelCalls: AcpSetModelParams[] = [];
	newSessionCalls: (AcpNewSessionParams & {
		readonly handlers?: AcpClientSessionHandlers;
	})[] = [];
	promptCalls: PromptContext[] = [];
	readonly #protocolHandlers = new Map<string, AcpClientHandlers>();
	readonly #sessionHandlers = new Map<string, AcpClientSessionHandlers>();
	#behavior: PromptBehavior | undefined;
	#nextSession = 0;

	get activeProtocolHandlerCount(): number {
		return this.#protocolHandlers.size;
	}

	setBehavior(behavior: PromptBehavior | undefined): void {
		this.#behavior = behavior;
	}

	async initialize(params: AcpClientInitializeParams): Promise<unknown> {
		this.initializeCalls += 1;
		this.initializeParams.push(params);
		return {};
	}

	async newSession(
		params: AcpNewSessionParams,
		handlers?: AcpClientSessionHandlers,
	): Promise<AcpNewSessionInfo> {
		this.#nextSession += 1;
		const sessionId = `workspace-session-${this.#nextSession}`;
		this.newSessionCalls.push({ ...params, ...(handlers === undefined ? {} : { handlers }) });
		if (handlers !== undefined) this.#sessionHandlers.set(sessionId, handlers);
		return {
			availableModels: [],
			configOptions: [],
			currentModelId: "workspace-model",
			promptCapabilities: { image: true },
			sessionId,
		};
	}

	setSessionHandlers(sessionId: string, handlers: AcpClientHandlers | undefined): void {
		if (handlers === undefined) {
			this.#protocolHandlers.delete(sessionId);
			return;
		}
		this.#protocolHandlers.set(sessionId, handlers);
	}

	async prompt(
		params: AcpPromptParams & {
			readonly onUpdate?: (update: AcpSessionUpdate) => void;
			readonly signal?: AbortSignal;
		},
	): Promise<{ readonly stopReason?: string }> {
		const handlers = this.#sessionHandlers.get(params.sessionId);
		const protocolHandlers = this.#protocolHandlers.get(params.sessionId);
		if (handlers === undefined || protocolHandlers === undefined) {
			throw new Error("ACP workspace handlers were not installed");
		}
		const context: PromptContext = {
			cwd: this.newSessionCalls.at(-1)?.cwd ?? "",
			emit: (update) => {
				params.onUpdate?.(update);
				void handlers.onSessionUpdate?.({ sessionId: params.sessionId, update });
			},
			handlers,
			params,
			protocolHandlers,
			sessionId: params.sessionId,
			text: promptText(params.prompt),
		};
		this.promptCalls.push(context);
		const result = await this.#behavior?.(context);
		return result ?? { stopReason: "end_turn" };
	}

	async setModel(params: AcpSetModelParams): Promise<void> {
		this.modelCalls.push(params);
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}

interface Harness {
	readonly client: FakeWorkspaceClient;
	readonly manager: AcpProcessManager;
	readonly provider: AcpModelProvider;
}

async function createHarness(
	options: {
		readonly behavior?: PromptBehavior;
		readonly profile?: ResolvedAcpProfile;
	} = {},
): Promise<Harness> {
	const root = await createTempDirectory("tsukaima-acp-workspace-");
	const profile = options.profile ?? createProfile();
	const client = new FakeWorkspaceClient();
	client.setBehavior(options.behavior);
	const manager = new AcpProcessManager({
		connect: async () => client,
		reaperIntervalMs: 3_600_000,
	});
	managers.push(manager);
	const provider = createAcpModelProvider({
		artifactsRootDir: join(root, "artifacts"),
		createPortImpl: (): PluginModelPort => ({
			modelId: profile.enabledModels[0]?.id ?? `${profile.id}:default`,
			models: {},
			providerId: profile.providerId,
		}),
		logger: silentLogger,
		processManager: manager,
		profile,
	});
	return { client, manager, provider };
}

function promptText(prompt: readonly unknown[]): string {
	const parts: string[] = [];
	for (const block of prompt) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
		parts.push(block.text);
	}
	return parts.join("\n");
}

function promptImageCount(prompt: readonly unknown[]): number {
	return prompt.filter((block) => isRecord(block) && block.type === "image").length;
}

function pngBytes(suffix: number): Uint8Array {
	return Uint8Array.from([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		0x49,
		0x48,
		0x44,
		0x52,
		suffix,
	]);
}

function mp4Bytes(suffix: number): Uint8Array {
	return Uint8Array.from([
		0x00,
		0x00,
		0x00,
		0x18,
		0x66,
		0x74,
		0x79,
		0x70,
		0x69,
		0x73,
		0x6f,
		0x6d,
		0x00,
		0x00,
		0x02,
		0x00,
		0x69,
		0x73,
		0x6f,
		0x6d,
		suffix,
	]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate()) {
		if (performance.now() > deadline) throw new Error("Timed out waiting for condition");
		await Bun.sleep(10);
	}
}

describe("runWorkspaceTurn", () => {
	test("streams events and collects generated artifacts without inputs", async () => {
		const cwd = await createTempDirectory("tsukaima-acp-workspace-run-");
		const generated = pngBytes(2);
		const inline = pngBytes(3);
		const reference = pngBytes(9);
		const video = mp4Bytes(4);
		const events: { readonly type: string }[] = [];
		let referenceImageBlocks = 0;
		const harness = await createHarness({
			behavior: async (context) => {
				referenceImageBlocks = promptImageCount(context.params.prompt);
				context.emit({
					content: { text: "Synthetic plan", type: "text" },
					sessionUpdate: "agent_thought_chunk",
				});
				context.emit({
					content: { text: "Working", type: "text" },
					sessionUpdate: "agent_message_chunk",
				});
				context.emit({
					rawInput: { branch: "synthetic" },
					sessionUpdate: "tool_call",
					status: "in_progress",
					title: "Synthetic tool",
					toolCallId: "tool-1",
				});
				context.emit({
					output: "tool complete",
					sessionUpdate: "tool_call_update",
					status: "completed",
					toolCallId: "tool-1",
				});
				context.emit({
					sessionUpdate: "tool_call",
					status: "in_progress",
					title: "Synthetic failing tool",
					toolCallId: "tool-2",
				});
				context.emit({
					output: "tool failed",
					sessionUpdate: "tool_call_update",
					status: "failed",
					toolCallId: "tool-2",
				});
				context.emit({
					content: {
						data: Buffer.from(inline).toString("base64"),
						mimeType: "image/png",
						type: "image",
					},
					sessionUpdate: "agent_message_chunk",
				});
				await writeFile(join(cwd, "generated.png"), generated);
				await mkdir(join(cwd, "output"), { recursive: true });
				await writeFile(join(cwd, "output", "clip.mp4"), video);
				await mkdir(join(cwd, "nested"), { recursive: true });
				await writeFile(join(cwd, "nested", "ignored.png"), pngBytes(5));
			},
		});

		const result = await harness.provider.runWorkspaceTurn?.({
			cwd,
			onEvent: (event) => events.push(event),
			prompt: "Synthetic workspace task",
			referenceImages: [{ bytes: reference, mimeType: "image/png" }],
			systemPrompt: "Synthetic system instructions",
			workspaceKind: "sandbox",
		});

		expect(result).toBeDefined();
		expect(result?.assistantText).toBe("Working");
		expect(result?.toolCalls).toBe(2);
		expect(result?.toolErrors).toBe(1);
		expect(result?.aborted).toBe(false);
		expect(result?.modelId).toBe("workspace-model");
		expect(events.map((event) => event.type)).toEqual([
			"thinking_delta",
			"text_delta",
			"tool_start",
			"tool_end",
			"tool_start",
			"tool_end",
		]);
		expect(events[2]).toMatchObject({
			argumentsText: '{"branch":"synthetic"}',
			callId: "tool-1",
			toolName: "Synthetic tool",
			type: "tool_start",
		});
		expect(events[3]).toMatchObject({
			callId: "tool-1",
			output: "tool complete",
			type: "tool_end",
		});
		expect(referenceImageBlocks).toBe(1);
		expect(result?.images?.map((image) => image.bytes)).toEqual(
			expect.arrayContaining([generated, inline]),
		);
		expect(result?.images).toHaveLength(2);
		expect(result?.videos?.[0]?.bytes).toEqual(video);
		expect(existsSync(cwd)).toBe(true);
		expect(existsSync(join(cwd, "inputs", "reference-0.png"))).toBe(true);
		expect(harness.client.initializeParams[0]?.clientCapabilities).toEqual({
			fs: { readTextFile: true, writeTextFile: true },
			terminal: true,
		});
		expect(harness.manager.snapshot()[0]?.capabilitiesKey).toBe("workspace-sandbox");
	});

	test("delegates filesystem, terminal, and permission requests", async () => {
		const cwd = await createTempDirectory("tsukaima-acp-workspace-tools-");
		const outside = await createTempDirectory("tsukaima-acp-workspace-outside-");
		await writeFile(join(cwd, "inside.txt"), "synthetic inside");
		await writeFile(join(outside, "escape.txt"), "synthetic escape");
		await symlink(join(outside, "escape.txt"), join(cwd, "escape-link"));

		const writes: { readonly content: string; readonly path: string }[] = [];
		const commands: { readonly args?: readonly string[]; readonly command: string }[] = [];
		const permissions: {
			readonly kind?: string | undefined;
			readonly path?: string | undefined;
			readonly rawInput?: unknown;
			readonly title?: string | undefined;
		}[] = [];
		const readContents: string[] = [];
		let traversalError: unknown;
		let symlinkError: unknown;
		let inputsWriteError: unknown;
		let protocolPermission: unknown;
		let deniedPermission: unknown;
		let terminalOutput: unknown;
		let sessionPermission: unknown;
		const harness = await createHarness({
			behavior: async (context) => {
				const read = await context.protocolHandlers.onFsRead?.({
					path: join(cwd, "inside.txt"),
					sessionId: context.sessionId,
				});
				readContents.push(read?.content ?? "");
				const aliasRead = await context.handlers.readTextFile?.({
					path: join(cwd, "inside.txt"),
					sessionId: context.sessionId,
				});
				if (isRecord(aliasRead) && typeof aliasRead.content === "string") {
					readContents.push(aliasRead.content);
				}
				await context.protocolHandlers.onFsWrite?.({
					content: "protocol write",
					path: join(cwd, "protocol.txt"),
					sessionId: context.sessionId,
				});
				await context.handlers.writeTextFile?.({
					content: "session write",
					path: join(cwd, "session.txt"),
					sessionId: context.sessionId,
				});
				try {
					await context.protocolHandlers.onFsRead?.({
						path: join(cwd, "..", "escape.txt"),
						sessionId: context.sessionId,
					});
				} catch (error) {
					traversalError = error;
				}
				try {
					await context.protocolHandlers.onFsRead?.({
						path: join(cwd, "escape-link"),
						sessionId: context.sessionId,
					});
				} catch (error) {
					symlinkError = error;
				}
				try {
					await context.protocolHandlers.onFsWrite?.({
						content: "nope",
						path: join(cwd, "inputs", "staged.txt"),
						sessionId: context.sessionId,
					});
				} catch (error) {
					inputsWriteError = error;
				}

				const created = await context.protocolHandlers.onTerminal?.({
					method: "terminal/create",
					params: {
						args: ["--synthetic"],
						command: "synthetic-command",
						sessionId: context.sessionId,
					},
				});
				const terminalId = isRecord(created) ? created.terminalId : undefined;
				if (typeof terminalId !== "string") throw new Error("terminal id missing");
				await context.protocolHandlers.onTerminal?.({
					method: "terminal/wait_for_exit",
					params: { sessionId: context.sessionId, terminalId },
				});
				terminalOutput = await context.protocolHandlers.onTerminal?.({
					method: "terminal/output",
					params: { sessionId: context.sessionId, terminalId },
				});
				await context.protocolHandlers.onTerminal?.({
					method: "terminal/release",
					params: { sessionId: context.sessionId, terminalId },
				});

				const createdAlias = await context.handlers.createTerminal?.({
					args: ["--alias"],
					command: "synthetic-alias",
					sessionId: context.sessionId,
				});
				const aliasId = isRecord(createdAlias) ? createdAlias.terminalId : undefined;
				if (typeof aliasId !== "string") throw new Error("alias terminal id missing");
				await context.handlers.waitForTerminalExit?.({
					sessionId: context.sessionId,
					terminalId: aliasId,
				});
				await context.handlers.releaseTerminal?.({
					sessionId: context.sessionId,
					terminalId: aliasId,
				});

				protocolPermission = await context.protocolHandlers.onPermissionRequest?.({
					options: [
						{ kind: "allow_once", name: "Allow once", optionId: "allow-once" },
						{ kind: "reject_once", name: "Deny", optionId: "deny" },
					],
					sessionId: context.sessionId,
					toolCall: {
						kind: "edit",
						rawInput: { path: join(cwd, "allowed.txt") },
						title: "Synthetic allowed edit",
						toolCallId: "permission-1",
					},
				});
				deniedPermission = await context.protocolHandlers.onPermissionRequest?.({
					options: [
						{ kind: "allow_once", name: "Allow once", optionId: "allow-once" },
						{ kind: "reject_once", name: "Deny", optionId: "deny" },
					],
					sessionId: context.sessionId,
					toolCall: {
						kind: "edit",
						rawInput: { path: join(cwd, "denied.txt") },
						title: "Synthetic denied edit",
						toolCallId: "permission-2",
					},
				});
				sessionPermission = await context.handlers.requestPermission?.({
					options: [{ kind: "allow_once", name: "Allow once", optionId: "allow-once" }],
					sessionId: context.sessionId,
					toolCall: {
						kind: "edit",
						rawInput: { path: join(cwd, "allowed.txt") },
						title: "Synthetic allowed alias",
						toolCallId: "permission-3",
					},
				});
			},
		});

		await harness.provider.runWorkspaceTurn?.({
			cwd,
			prompt: "Synthetic tool task",
			toolHandlers: {
				async authorizePermission(input) {
					permissions.push(input);
					return input.path?.endsWith("allowed.txt") === true;
				},
				async executeCommand(input) {
					commands.push({
						command: input.command,
						...(input.args === undefined ? {} : { args: input.args }),
					});
					return { exitCode: 0, output: `output:${input.command}` };
				},
				async readTextFile(input) {
					return { content: await readFile(input.path, "utf8") };
				},
				async writeTextFile(input) {
					writes.push(input);
					await writeFile(input.path, input.content);
				},
			},
			workspaceKind: "sandbox",
		});

		expect(readContents).toEqual(["synthetic inside", "synthetic inside"]);
		expect(writes.map((write) => write.path)).toEqual([
			join(cwd, "protocol.txt"),
			join(cwd, "session.txt"),
		]);
		expect(await readFile(join(cwd, "protocol.txt"), "utf8")).toBe("protocol write");
		expect(traversalError).toBeInstanceOf(Error);
		expect(symlinkError).toBeInstanceOf(Error);
		expect(inputsWriteError).toBeInstanceOf(Error);
		expect(commands).toEqual([
			{ args: ["--synthetic"], command: "synthetic-command" },
			{ args: ["--alias"], command: "synthetic-alias" },
		]);
		expect(terminalOutput).toMatchObject({
			exitStatus: { exitCode: 0 },
			output: "output:synthetic-command",
		});
		expect(protocolPermission).toEqual({ optionId: "allow-once", outcome: "selected" });
		expect(deniedPermission).toEqual({ outcome: "cancelled" });
		expect(sessionPermission).toEqual({ optionId: "allow-once", outcome: "selected" });
		expect(permissions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "edit",
					path: join(cwd, "allowed.txt"),
					title: "Synthetic allowed edit",
				}),
				expect.objectContaining({ path: join(cwd, "denied.txt") }),
			]),
		);
	});

	test("rejects filesystem and terminal access when tool handlers are absent", async () => {
		const cwd = await createTempDirectory("tsukaima-acp-workspace-missing-");
		let readError: unknown;
		let writeError: unknown;
		let terminalError: unknown;
		const harness = await createHarness({
			behavior: async (context) => {
				try {
					await context.protocolHandlers.onFsRead?.({
						path: join(cwd, "missing.txt"),
						sessionId: context.sessionId,
					});
				} catch (error) {
					readError = error;
				}
				try {
					await context.protocolHandlers.onFsWrite?.({
						content: "missing",
						path: join(cwd, "missing.txt"),
						sessionId: context.sessionId,
					});
				} catch (error) {
					writeError = error;
				}
				try {
					await context.handlers.createTerminal?.({
						command: "synthetic",
						sessionId: context.sessionId,
					});
				} catch (error) {
					terminalError = error;
				}
			},
		});

		await harness.provider.runWorkspaceTurn?.({
			cwd,
			prompt: "Synthetic missing handlers",
			workspaceKind: "coding",
		});

		expect(readError).toBeInstanceOf(Error);
		expect(writeError).toBeInstanceOf(Error);
		expect(terminalError).toBeInstanceOf(Error);
	});

	test("reuses stateful sessions and disposes them by session key", async () => {
		const cwd = await createTempDirectory("tsukaima-acp-workspace-reuse-");
		const harness = await createHarness({
			behavior: async (context) => {
				context.emit({
					content: { text: `reply:${context.text}`, type: "text" },
					sessionUpdate: "agent_message_chunk",
				});
			},
		});

		const first = await harness.provider.runWorkspaceTurn?.({
			cwd,
			previousTranscript: "Previous synthetic turn",
			prompt: "First prompt",
			sessionKey: "workspace-1",
			systemPrompt: "Synthetic system prompt",
			workspaceKind: "coding",
		});
		expect(first?.assistantText).toContain("First prompt");
		expect(harness.client.newSessionCalls).toHaveLength(1);
		expect(harness.client.promptCalls[0]?.text).toContain("Synthetic system prompt");
		expect(harness.client.promptCalls[0]?.text).toContain("Previous synthetic turn");
		expect(harness.manager.snapshot()[0]?.activeSessions).toBe(1);

		const second = await harness.provider.runWorkspaceTurn?.({
			cwd,
			prompt: "Second prompt",
			sessionKey: "workspace-1",
			systemPrompt: "Synthetic system prompt",
			workspaceKind: "coding",
		});
		expect(second?.assistantText).toContain("Second prompt");
		expect(harness.client.newSessionCalls).toHaveLength(1);
		expect(harness.client.promptCalls[1]?.text).not.toContain("Synthetic system prompt");
		expect(harness.client.promptCalls[1]?.text).not.toContain("Previous synthetic turn");

		await harness.provider.disposeWorkspaceSession?.("workspace-1");
		expect(harness.manager.snapshot()[0]?.activeSessions).toBe(0);
		expect(harness.client.activeProtocolHandlerCount).toBe(0);

		await harness.provider.runWorkspaceTurn?.({
			cwd,
			prompt: "Third prompt",
			sessionKey: "workspace-1",
			workspaceKind: "coding",
		});
		expect(harness.client.newSessionCalls).toHaveLength(2);
		expect(harness.manager.snapshot()[0]?.activeSessions).toBe(1);
		await harness.provider.disposeAllWorkspaceSessions();
		expect(harness.manager.snapshot()[0]?.activeSessions).toBe(0);
	});

	test("aborts a real ACP workspace prompt with session/cancel", async () => {
		const cwd = await createTempDirectory("tsukaima-acp-workspace-abort-");
		const root = await createTempDirectory("tsukaima-acp-workspace-abort-provider-");
		let client: AcpClient | undefined;
		const manager = new AcpProcessManager({
			connect: async (spec: AcpSpawnSpec) => {
				client = connectAcpStdio({
					args: [...spec.args],
					command: spec.command,
					cwd: spec.cwd,
					env: spec.env,
					requestTimeoutMs: spec.profile.requestTimeoutMs,
				});
				return client as unknown as AcpManagedClient;
			},
			hostEnv: {
				HOME: process.env.HOME ?? "/tmp",
				PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			},
			reaperIntervalMs: 3_600_000,
		});
		managers.push(manager);
		const profile = createProfile({
			args: [FIXTURE_PATH],
			command: process.execPath,
			models: [createAcpModel("mock-model-1", { enabled: true })],
		});
		const provider = createAcpModelProvider({
			artifactsRootDir: join(root, "artifacts"),
			createPortImpl: (): PluginModelPort => ({
				modelId: "mock-model-1",
				models: {},
				providerId: profile.providerId,
			}),
			logger: silentLogger,
			processManager: manager,
			profile,
		});
		const controller = new AbortController();

		const result = await provider.runWorkspaceTurn?.({
			cwd,
			onEvent: (event) => {
				if (event.type === "thinking_delta") controller.abort();
			},
			prompt: "Synthetic abort prompt",
			signal: controller.signal,
			workspaceKind: "coding",
		});

		expect(result?.aborted).toBe(true);
		expect(result?.stopReason).toBe("cancelled");
		expect(existsSync(cwd)).toBe(true);
		await waitFor(() => client?.getStderr().includes("[mock-acp] cancel 1") === true);
		expect(client?.getStderr()).toContain("[mock-acp] cancel 1");
	});
});
