import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { eq, asc } from "drizzle-orm";
import {
	createPiWorkspaceRunner,
	type PiWorkspaceNativeToolName,
	type PiWorkspaceRunner,
	type PiWorkspaceRunResult,
	type SandboxExecutor,
} from "@tsukaima/coding";
import type { ConversationAgentSettings, LiveRunSnapshot, ModelPort } from "@tsukaima/core";
import type { SessionContextStats, WorkspaceTodoStatus } from "@tsukaima/contracts";
import {
	chatObjects,
	codingTasks,
	conversations,
	messages,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry, PluginModelProvider } from "@tsukaima/sdk";
import {
	defineTool,
	ModelRuntime,
	type AgentSessionEvent,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Type } from "typebox";
import type { Logger } from "../logging.ts";
import { record as recordOf } from "../records.ts";
import type { ConversationRunAnchor, ConversationRunService } from "./conversation-runs.ts";
import type { MediaService } from "./media-service.ts";
import type { WorkspaceReferenceService } from "./workspace-references.ts";
import type { WorkspaceTodoService } from "./workspace-todos.ts";
import type { GitIdentity } from "./git-identity.ts";
import {
	createWorkspaceProviderSession,
	type WorkspaceProviderOutputFile,
} from "./workspace-provider-session.ts";
import {
	RUNTIME_RESTART_DEFAULT_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_REASON_LENGTH,
	type AdminRuntimeRestartPort,
} from "./admin-runtime-tools.ts";
import { createWorkspaceToolCompressionTools } from "./tool-compression-tools.ts";
import type { ToolCompressionService } from "./tool-compression.ts";
import {
	createMaintenanceDataHygieneTools,
	type DataHygieneToolRun,
} from "./data-hygiene-tools.ts";
import type { DataHygieneService, DataHygieneStickerPort } from "./data-hygiene.ts";
import type { MemoryService } from "./memory-service.ts";

export const WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS = 120;

const DEFAULT_PATH_ALLOWLIST = [
	"README.md",
	"apps",
	"docs",
	"package.json",
	"packages",
	"plugins",
	"src",
	"tests",
	"tools",
] as const;
const DEFAULT_ALLOWED_COMMANDS = ["bun", "git", "rg"] as const;

export const WORKSPACE_NATIVE_TASK_CONSTRAINTS = {
	allowedCommands: [...DEFAULT_ALLOWED_COMMANDS],
	maxOutputBytes: 64 * 1024,
	pathAllowlist: [...DEFAULT_PATH_ALLOWLIST],
	timeoutMs: 120_000,
} as const;

export const SANDBOX_TASK_CONSTRAINTS = {
	allowedCommands: [
		"awk",
		"base64",
		"bun",
		"cat",
		"cp",
		"cut",
		"date",
		"diff",
		"echo",
		"file",
		"grep",
		"head",
		"iconv",
		"jq",
		"ls",
		"mkdir",
		"mv",
		"node",
		"pandoc",
		"pdftotext",
		"printf",
		"pwd",
		"python3",
		"rg",
		"rm",
		"sed",
		"sha256sum",
		"sort",
		"stat",
		"tail",
		"tar",
		"touch",
		"tr",
		"uniq",
		"unzip",
		"wc",
		"zip",
	] as const,
	maxFileBytes: 10 * 1024 * 1024,
	maxOutputBytes: 64 * 1024,
	maxWriteBytes: 2 * 1024 * 1024,
	pathAllowlist: ["."],
	timeoutMs: 30_000,
} as const;

/** Adapt the host-owned plugin ModelPort to the canonical Pi model runtime. */
export async function createPiModelRuntime(
	port: ModelPort,
	ref: { readonly modelId: string; readonly providerId: string },
): Promise<{ readonly model: Model<Api>; readonly runtime: ModelRuntime }> {
	const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
	for (const provider of port.models.getProviders()) runtime.registerNativeProvider(provider);
	const model = runtime.getModel(ref.providerId, ref.modelId);
	if (model === undefined) {
		throw new Error(`Workspace model ${ref.providerId}/${ref.modelId} is not available`);
	}
	return { model, runtime };
}

export interface WorkspaceTaskWorktree {
	readonly analysisOnly: boolean;
	readonly path: string;
	readonly baseRef: string;
	readonly constraints: {
		readonly allowedCommands: readonly string[];
		readonly pathAllowlist: readonly string[];
		readonly maxOutputBytes?: number;
		readonly timeoutMs?: number;
	};
}

export interface WorkspaceNativeDispatchInput {
	readonly context?: string | undefined;
	readonly deliveryMode: "follow-up" | "interrupt" | "steer";
	readonly messageId: string;
	/** Anchor already opened by the shared ingress for a steer; the run itself continues. */
	readonly runAnchor?: ConversationRunAnchor | undefined;
	readonly sessionId: string;
	readonly text: string;
}

export interface WorkspaceRunFinishedEvent {
	readonly aborted: boolean;
	readonly assistantText: string;
	readonly failure?: string;
	readonly outputFiles?: readonly WorkspaceProviderOutputFile[];
	readonly sessionId: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
}

export interface WorkspaceNativeRunnerOptions {
	readonly agentDirRoot: string;
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly finalizeLiveRun: (sessionId: string, entryId: string) => Promise<void>;
	readonly emitAfterReply: (payload: {
		readonly channelId: string | null;
		readonly chatObjectId: string;
		readonly deliveryStatus: "sent";
		readonly entryId: string;
		readonly sessionId: string;
		readonly text: string;
	}) => void;
	readonly ensureWorktree: (taskId: string) => Promise<WorkspaceTaskWorktree>;
	readonly executor: () => Promise<SandboxExecutor>;
	readonly sandboxExecutor: () => Promise<SandboxExecutor>;
	readonly gitIdentity: () => Promise<GitIdentity> | GitIdentity;
	readonly logger: Logger;
	readonly media?: MediaService;
	readonly onLiveRun: (
		sessionId: string,
		durableConversationId: string,
		snapshot: LiveRunSnapshot,
	) => void;
	readonly onRunFinished?: (event: WorkspaceRunFinishedEvent) => Promise<void> | void;
	readonly authorizeCoding: (sessionId: string) => Promise<boolean>;
	readonly authorizeMaintenance: (sessionId: string) => Promise<boolean>;
	readonly authorizeSandbox: (sessionId: string) => Promise<boolean>;
	readonly references: WorkspaceReferenceService;
	readonly resolveAgentSettings: (sessionId: string) => Promise<ConversationAgentSettings>;
	readonly resolveModel: (ref: {
		readonly modelId: string;
		readonly providerId: string;
	}) => Promise<{ readonly model: Model<Api>; readonly runtime: ModelRuntime }>;
	/**
	 * Optional lookup for providers that implement `runWorkspaceTurn` natively (e.g. ACP CLIs)
	 * instead of running inside `PiWorkspaceRunner`.
	 */
	readonly resolveWorkspaceProvider?: (providerId: string) => PluginModelProvider | undefined;
	readonly repositoryRoot: string;
	readonly runs?: (() => ConversationRunService | undefined) | undefined;
	/** Durable restart coordinator exposed to governed workspace turns. */
	readonly runtimeRestart?: AdminRuntimeRestartPort | undefined;
	readonly sessionDirRoot: string;
	readonly sandboxRoot: string;
	readonly sandboxPrompt: (input: {
		readonly goal: string | null;
		readonly sessionId: string;
	}) => string;
	readonly taskPrompt: (input: {
		readonly baseRef: string;
		readonly goal: string | null;
		readonly repositoryRoot: string;
		readonly taskId: string;
	}) => Promise<string> | string;
	readonly todos: WorkspaceTodoService;
	readonly toolCompression?: () => Pick<
		ToolCompressionService,
		"getState" | "resetOverride" | "saveOverride"
	>;
	readonly dataHygiene?: () => Pick<DataHygieneService, "recordRunOutcome">;
	readonly memory?: () => Pick<
		MemoryService,
		| "get"
		| "hygieneAuditCandidates"
		| "isConsolidating"
		| "mergeForHygiene"
		| "resolveForHygiene"
		| "revokeForHygiene"
	>;
	readonly stickerHygiene?: () => DataHygieneStickerPort | undefined;
	readonly prepareHygieneWriteRun?: (input: {
		readonly runId: string;
		readonly scope: DataHygieneToolRun["scope"];
	}) => Promise<void>;
	readonly worktreeRoot: string;
}

interface PipeMessageBlock {
	readonly text?: string;
	readonly thinking?: string;
	readonly type?: string;
	readonly id?: string;
	readonly name?: string;
	readonly arguments?: unknown;
}

interface PipeMessage {
	readonly content?: readonly PipeMessageBlock[];
	readonly model?: string;
	readonly provider?: string;
	readonly role?: string;
	readonly stopReason?: string;
	readonly timestamp?: number;
}

interface WorkspaceContext {
	readonly baseRef: string;
	readonly chatObjectId: string;
	readonly durableConversationId: string;
	readonly goal: string | null;
	readonly repositoryRoot: string;
	readonly sessionId: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
	readonly hygieneRun?: DataHygieneToolRun | undefined;
	readonly worktreePath: string;
}

interface NativeToolState {
	readonly argumentsText: string | undefined;
	readonly callId: string;
	isError: boolean;
	output: string;
	status: "done" | "pending" | "running";
	readonly toolName: string;
}

interface NativeRunState {
	readonly conversationId: string;
	readonly durableConversationId: string;
	readonly runId: string;
	readonly sessionId: string;
	readonly startedAtMs: number;
	attempt: number | undefined;
	draftTools: {
		readonly argumentsText: string | undefined;
		readonly callId: string;
		readonly toolName: string;
	}[];
	failure: string | undefined;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	partialText: string | undefined;
	partialThinking: string | undefined;
	retry: { readonly at: number; readonly error: string } | undefined;
	settled: boolean;
	thinkingSteps: string[];
	tools: NativeToolState[];
	turns: number;
}

interface NativeSession {
	readonly session: NativeSessionHandle;
	activeRun: Promise<void> | undefined;
	agentDir: string;
	readonly agentSettingsSignature: string;
	readonly durableConversationId: string;
	readonly sessionFile: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
	readonly worktreePath: string;
}

interface NativeSessionHandle {
	readonly abort: () => Promise<void>;
	readonly dispose: () => Promise<void>;
	readonly runner?: PiWorkspaceRunner;
	readonly run: (
		text: string,
		options?: { readonly messageId?: string },
	) => Promise<
		PiWorkspaceRunResult & { readonly outputFiles?: readonly WorkspaceProviderOutputFile[] }
	>;
	readonly subscribe: (listener: (event: AgentSessionEvent) => void) => () => void;
	readonly supportsInlineSteer: boolean;
	isStreaming: () => boolean;
	queue: (text: string, behavior: "followUp" | "steer") => Promise<void>;
}

function jsonText(value: unknown): string {
	return JSON.stringify(value);
}

function toolResult(value: unknown) {
	return {
		content: [{ text: typeof value === "string" ? value : jsonText(value), type: "text" as const }],
		details: undefined,
	};
}

function textOfBlocks(blocks: readonly PipeMessageBlock[] | undefined): string {
	if (blocks === undefined) return "";
	return blocks
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("");
}

function thinkingOfBlocks(blocks: readonly PipeMessageBlock[] | undefined): string {
	if (blocks === undefined) return "";
	return blocks
		.filter((block) => block.type === "thinking" && typeof block.thinking === "string")
		.map((block) => block.thinking ?? "")
		.join("");
}

function argumentsText(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const text = JSON.stringify(value);
		return text === undefined || text === "{}" ? undefined : text.slice(0, 400);
	} catch {
		return undefined;
	}
}

/** Cap for tool output included in live snapshots; full output stays in the model transcript. */
export const WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS = 4_000;
const LIVE_TOOL_OUTPUT_TRUNCATION_MARKER = "\n… [truncated]";

function toolResultText(result: unknown): string {
	const record = recordOf(result);
	const content = Array.isArray(record.content) ? record.content : [];
	return content
		.map((part) => recordOf(part))
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => String(part.text))
		.join("\n");
}

function liveToolResultText(result: unknown): string {
	const text = toolResultText(result);
	if (text.length <= WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS) return text;
	return `${text.slice(
		0,
		WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS - LIVE_TOOL_OUTPUT_TRUNCATION_MARKER.length,
	)}${LIVE_TOOL_OUTPUT_TRUNCATION_MARKER}`;
}

function snapshotOf(state: NativeRunState): LiveRunSnapshot {
	return {
		attempt: state.attempt,
		conversationId: state.durableConversationId,
		draftTools: state.draftTools,
		failure: state.failure,
		generationStartedAtMs: undefined,
		model: state.model,
		partialText: state.partialText,
		partialThinking: state.partialThinking,
		retry: state.retry,
		runId: state.runId,
		settled: state.settled,
		startedAtMs: state.startedAtMs,
		tools: state.tools.map((tool) => ({
			argumentsText: tool.argumentsText,
			callId: tool.callId,
			...(tool.isError ? { isError: true } : {}),
			output: tool.output.length === 0 ? undefined : tool.output,
			status: tool.status,
			toolName: tool.toolName,
		})),
		turns: state.turns,
	};
}

/**
 * A Workspace-only Pi session.
 *
 * Durable chat is untouched: this class is reached only from the workspace branch of the shared
 * session-messaging ingress. It owns one native Pi session per workspace, persists the answer into
 * the domain transcript, and projects Pi's own events into the existing live-run cache.
 */
export class WorkspaceNativeRunner {
	readonly #options: WorkspaceNativeRunnerOptions;
	readonly #sessions = new Map<string, NativeSession>();
	readonly #locks = new Map<string, Promise<void>>();
	readonly #lastLiveAt = new Map<string, number>();

	constructor(options: WorkspaceNativeRunnerOptions) {
		this.#options = options;
	}

	#db(): TsukaimaDatabase {
		const database = this.#options.database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async #withLock<T>(sessionId: string, body: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.#locks.set(sessionId, tail);
		await previous;
		try {
			return await body();
		} finally {
			release();
			void tail.then(() => {
				if (this.#locks.get(sessionId) === tail) this.#locks.delete(sessionId);
			});
		}
	}

	async dispatch(input: WorkspaceNativeDispatchInput): Promise<void> {
		await this.#withLock(input.sessionId, async () => {
			const context = await this.#context(input.sessionId);
			const authorized =
				context.workspaceKind === "sandbox"
					? await this.#options.authorizeSandbox(input.sessionId)
					: context.workspaceKind === "maintenance"
						? await this.#options.authorizeMaintenance(input.sessionId)
						: await this.#options.authorizeCoding(input.sessionId);
			if (!authorized) {
				throw new Error(
					context.workspaceKind === "sandbox"
						? "Workspace sandbox capability is disabled"
						: context.workspaceKind === "maintenance"
							? "Workspace maintenance capability is disabled"
							: "Workspace coding capability is disabled",
				);
			}
			const native = await this.#ensureSession(context);
			const prompt = this.#composePrompt(input.text, input.context);
			if (native.activeRun !== undefined) {
				if (native.session.isStreaming()) {
					if (
						input.deliveryMode === "follow-up" ||
						(input.deliveryMode === "steer" && !native.session.supportsInlineSteer)
					) {
						// A follow-up (or steer on a turn-based provider executor) waits for the current
						// turn to settle, then runs as its own run anchored after its user message.
						const previous = native.activeRun;
						const followUp = (async () => {
							await previous.catch(() => undefined);
							await this.#startRun(native, context, prompt, input.messageId);
						})();
						native.activeRun = followUp;
						void followUp.finally(() => {
							if (native.activeRun === followUp) native.activeRun = undefined;
						});
						return;
					}
					if (input.deliveryMode === "steer") {
						await native.session.queue(prompt, "steer");
						return;
					}
					if (input.deliveryMode === "interrupt") {
						await native.session.abort();
						await native.activeRun.catch(() => undefined);
					}
				} else if (input.deliveryMode !== "interrupt") {
					await native.activeRun.catch(() => undefined);
				} else {
					await native.session.abort();
					await native.activeRun.catch(() => undefined);
				}
			}
			if (native.activeRun !== undefined) await native.activeRun.catch(() => undefined);
			await this.#startRun(native, context, prompt, input.messageId, input.runAnchor);
		});
	}

	/** Abort one workspace turn. Returns false when the session never used the native runner. */
	async abort(sessionId: string): Promise<boolean> {
		return await this.#withLock(sessionId, async () => {
			const native = this.#sessions.get(sessionId);
			if (native === undefined) return false;
			await native.session.abort();
			return true;
		});
	}

	isRunning(sessionId: string): boolean {
		return this.#sessions.get(sessionId)?.activeRun !== undefined;
	}

	contextStats(sessionId: string): SessionContextStats | null {
		const runner = this.#sessions.get(sessionId)?.session.runner;
		if (runner === undefined) return null;
		const session = runner.session;
		const model = session.model;
		if (model === undefined) return null;
		const branch = session.sessionManager.getBranch();
		const compacted = branch.some((entry) => entry.type === "compaction");
		const compaction = session.settingsManager.getCompactionSettings(model);
		const contextWindow = model.contextWindow;
		const bufferTokens = compaction.enabled ? Math.min(contextWindow, compaction.reserveTokens) : 0;
		const tools = session.getActiveToolNames().map((name) => {
			const definition = session.getToolDefinition(name);
			const description = definition?.description ?? "";
			return {
				deferred: false,
				description,
				name,
				tokens: estimateTextTokens(
					JSON.stringify({ description, name, parameters: definition?.parameters }),
				),
			};
		});
		const toolsTokens = tools.reduce((total, tool) => total + tool.tokens, 0);
		const systemTokens = estimateTextTokens(session.systemPrompt);
		const base = toolsTokens + systemTokens;
		const usage = session.getContextUsage()?.tokens;
		const hasProviderUsage = session.messages.some(
			(message) => message.role === "assistant" && calculateContextTokens(message.usage) > 0,
		);
		const usedTokens =
			usage != null && hasProviderUsage
				? Math.max(base, usage)
				: base + estimateTextTokens(JSON.stringify(session.messages));
		return {
			autocompact: {
				backgroundTokens: 0,
				bufferTokens,
				enabled: compaction.enabled,
				keepRecentTokens: compaction.keepRecentTokens,
			},
			categories: {
				memoriesTokens: 0,
				messagesTokens: usedTokens - base,
				otherSystemTokens: systemTokens,
				personaTokens: 0,
				policyTokens: 0,
				toolsTokens,
				turnContextTokens: 0,
			},
			compacted,
			// A workspace session runs its own agent, so it never inherits a cross-day handoff.
			baselineSummary: null,
			contextWindow,
			deferredToolsTokens: 0,
			freeSpaceTokens: Math.max(0, contextWindow - usedTokens - bufferTokens),
			measuredUsageTokens: null,
			memories: { enabled: false, items: [], recentCount: 0, warmTopics: [] },
			messageCount: session.messages.length,
			model: { modelId: model.id, providerId: model.provider },
			personaName: null,
			sections: [
				{ key: "system", label: "System", text: session.systemPrompt, tokens: systemTokens },
			],
			tokenSource: "estimated",
			tools,
			usedPercent: contextWindow > 0 ? Math.min(100, (usedTokens / contextWindow) * 100) : 0,
			usedTokens,
		};
	}

	async dispose(): Promise<void> {
		const sessions = [...this.#sessions.values()];
		this.#sessions.clear();
		this.#locks.clear();
		this.#lastLiveAt.clear();
		await Promise.all(
			sessions.map(async (native) => {
				await native.session.abort().catch(() => undefined);
				await native.activeRun?.catch(() => undefined);
				await native.session.dispose().catch(() => undefined);
				await rm(native.agentDir, { force: true, recursive: true }).catch(() => undefined);
			}),
		);
	}

	async #context(sessionId: string): Promise<WorkspaceContext> {
		const database = this.#db();
		const [row] = await database
			.select({
				chat: chatObjects,
				conversation: conversations,
				workspace: workspaceSessions,
			})
			.from(workspaceSessions)
			.innerJoin(conversations, eq(conversations.id, workspaceSessions.id))
			.innerJoin(chatObjects, eq(chatObjects.id, workspaceSessions.chatObjectId))
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (row === undefined) throw new Error("workspace_not_found");
		const workspaceKind = row.workspace.workspaceKind;
		if (workspaceKind === "maintenance") {
			// Maintenance workspaces have no coding task or git worktree. The runner gets a
			// disposable session-local cwd and no native repository tools.
			return {
				baseRef: "maintenance",
				chatObjectId: row.chat.id,
				durableConversationId: row.conversation.durableConversationId,
				goal: row.workspace.goal,
				repositoryRoot: row.workspace.repositoryRoot,
				sessionId,
				taskId: "",
				workspaceKind: "maintenance",
				...(() => {
					const run = this.#hygieneRun(row.workspace.tagsJson);
					return run === undefined ? {} : { hygieneRun: run };
				})(),
				worktreePath: join(this.#options.sessionDirRoot, sessionId, "maintenance"),
			};
		}
		if (row.workspace.taskId === null) {
			throw new Error("workspace_task_not_started");
		}
		const [task] = await database
			.select()
			.from(codingTasks)
			.where(eq(codingTasks.id, row.workspace.taskId))
			.limit(1);
		if (task === undefined) throw new Error("workspace_task_not_found");
		if (workspaceKind === "sandbox") {
			const sandboxPath = row.workspace.sandboxPath;
			if (sandboxPath === null) throw new Error("sandbox_path_missing");
			return {
				baseRef: "sandbox",
				chatObjectId: row.chat.id,
				durableConversationId: row.conversation.durableConversationId,
				goal: row.workspace.goal,
				repositoryRoot: row.workspace.repositoryRoot,
				sessionId,
				taskId: task.id,
				workspaceKind: "sandbox",
				worktreePath: sandboxPath,
			};
		}
		const worktree = await this.#options.ensureWorktree(task.id);
		return {
			baseRef: worktree.baseRef,
			chatObjectId: row.chat.id,
			durableConversationId: row.conversation.durableConversationId,
			goal: row.workspace.goal,
			repositoryRoot: row.workspace.repositoryRoot,
			sessionId,
			taskId: task.id,
			workspaceKind: "coding",
			worktreePath: worktree.path,
		};
	}

	async #ensureSession(context: WorkspaceContext): Promise<NativeSession> {
		const agentSettings = await this.#options.resolveAgentSettings(context.sessionId);
		const signature = JSON.stringify(agentSettings);
		const existing = this.#sessions.get(context.sessionId);
		if (existing !== undefined && existing.agentSettingsSignature === signature) {
			return existing;
		}
		if (existing !== undefined) {
			await existing.session.abort().catch(() => undefined);
			await existing.activeRun?.catch(() => undefined);
			await existing.session.dispose().catch(() => undefined);
			this.#sessions.delete(context.sessionId);
		}
		const agentDir = join(this.#options.agentDirRoot, context.sessionId);
		const sessionDir = join(this.#options.sessionDirRoot, context.sessionId);
		await mkdir(agentDir, { recursive: true });
		await mkdir(sessionDir, { recursive: true });
		if (context.workspaceKind === "maintenance") {
			await mkdir(context.worktreePath, { recursive: true });
		}
		const sessionFile = join(sessionDir, "session.jsonl");
		const provider =
			agentSettings.model?.providerId === undefined
				? undefined
				: this.#options.resolveWorkspaceProvider?.(agentSettings.model.providerId);
		if (
			context.workspaceKind !== "maintenance" &&
			provider?.runWorkspaceTurn !== undefined &&
			agentSettings.model !== undefined &&
			agentSettings.model !== null
		) {
			const systemPrompt =
				context.workspaceKind === "sandbox"
					? this.#options.sandboxPrompt(context)
					: await this.#options.taskPrompt({
							baseRef: context.baseRef,
							goal: context.goal,
							repositoryRoot: context.repositoryRoot,
							taskId: context.taskId,
						});
			const worktreeTask =
				context.workspaceKind === "sandbox"
					? undefined
					: await this.#options.ensureWorktree(context.taskId);
			const providerSession = createWorkspaceProviderSession({
				allowedCommands:
					context.workspaceKind === "sandbox"
						? [...SANDBOX_TASK_CONSTRAINTS.allowedCommands]
						: worktreeTask!.constraints.allowedCommands,
				...(worktreeTask?.analysisOnly !== undefined
					? { analysisOnly: worktreeTask.analysisOnly }
					: {}),
				cwd: context.worktreePath,
				...(context.workspaceKind === "sandbox"
					? {
							maxFileBytes: SANDBOX_TASK_CONSTRAINTS.maxFileBytes,
							maxOutputBytes: SANDBOX_TASK_CONSTRAINTS.maxOutputBytes,
							maxWriteBytes: SANDBOX_TASK_CONSTRAINTS.maxWriteBytes,
							timeoutMs: SANDBOX_TASK_CONSTRAINTS.timeoutMs,
						}
					: {
							...(worktreeTask?.constraints.maxOutputBytes === undefined
								? {}
								: { maxOutputBytes: worktreeTask.constraints.maxOutputBytes }),
							...(worktreeTask?.constraints.timeoutMs === undefined
								? {}
								: { timeoutMs: worktreeTask.constraints.timeoutMs }),
						}),
				media: this.#options.media,
				modelId: agentSettings.model.modelId,
				pathAllowlist:
					context.workspaceKind === "sandbox"
						? [...SANDBOX_TASK_CONSTRAINTS.pathAllowlist]
						: worktreeTask!.constraints.pathAllowlist,
				provider,
				sandboxExecutor: this.#options.sandboxExecutor,
				sessionId: context.sessionId,
				systemPrompt,
				...(agentSettings.thinkingLevel === undefined || agentSettings.thinkingLevel === null
					? {}
					: { thinkingLevel: agentSettings.thinkingLevel }),
				workspaceKind: context.workspaceKind,
			});
			const native: NativeSession = {
				activeRun: undefined,
				agentDir,
				agentSettingsSignature: signature,
				durableConversationId: context.durableConversationId,
				session: {
					abort: () => providerSession.abort(),
					dispose: () => providerSession.dispose(),
					isStreaming: () => providerSession.isStreaming(),
					queue: async () => {
						throw new Error(
							"Inline steer is handled as a queued follow-up for workspace providers",
						);
					},
					run: async (text, options) => {
						const previousTranscript = await this.#recentTranscript(
							context.sessionId,
							options?.messageId,
						);
						return await providerSession.run(
							text,
							previousTranscript === undefined ? {} : { previousTranscript },
						);
					},
					subscribe: (listener) => providerSession.subscribe(listener),
					supportsInlineSteer: false,
				},
				sessionFile,
				taskId: context.taskId,
				workspaceKind: context.workspaceKind,
				worktreePath: context.worktreePath,
			};
			this.#sessions.set(context.sessionId, native);
			return native;
		}
		const { model, runtime } = await this.#resolveModel(agentSettings);
		const runner =
			context.workspaceKind === "sandbox"
				? await createPiWorkspaceRunner({
						agentDir,
						allowedCommands: [...SANDBOX_TASK_CONSTRAINTS.allowedCommands],
						appendPrompt: [this.#options.sandboxPrompt(context)],
						additionalTools: this.#sandboxTools(context),
						bashMode: "governed",
						executor: this.#options.sandboxExecutor,
						maxFileBytes: SANDBOX_TASK_CONSTRAINTS.maxFileBytes,
						maxOutputBytes: SANDBOX_TASK_CONSTRAINTS.maxOutputBytes,
						maxWriteBytes: SANDBOX_TASK_CONSTRAINTS.maxWriteBytes,
						model,
						modelRuntime: runtime,
						nativeTools: ["read", "bash", "edit", "write"],
						pathAllowlist: [...SANDBOX_TASK_CONSTRAINTS.pathAllowlist],
						requireIsolatedSandbox: true,
						sandboxMode: true,
						sessionFile,
						thinkingLevel: agentSettings.thinkingLevel ?? "off",
						timeoutMs: SANDBOX_TASK_CONSTRAINTS.timeoutMs,
						worktreePath: context.worktreePath,
						worktreeRoot: this.#options.sandboxRoot,
					})
				: context.workspaceKind === "maintenance"
					? await createPiWorkspaceRunner({
							agentDir,
							allowedCommands: [...WORKSPACE_NATIVE_TASK_CONSTRAINTS.allowedCommands],
							additionalTools: [
								...this.#toolCompressionTools(),
								...this.#maintenanceTools(context.hygieneRun),
							],
							executor: this.#options.executor,
							model,
							modelRuntime: runtime,
							nativeTools: [],
							pathAllowlist: [...WORKSPACE_NATIVE_TASK_CONSTRAINTS.pathAllowlist],
							sessionFile,
							thinkingLevel: agentSettings.thinkingLevel ?? "off",
							worktreePath: context.worktreePath,
						})
					: await (async () => {
							const worktreeTask = await this.#options.ensureWorktree(context.taskId);
							const nativeTools: readonly PiWorkspaceNativeToolName[] = worktreeTask.analysisOnly
								? ["read"]
								: ["read", "bash", "edit", "write"];
							return await createPiWorkspaceRunner({
								agentDir,
								allowedCommands: worktreeTask.constraints.allowedCommands,
								bashMode: "host",
								requireIsolatedSandbox: false,
								appendPrompt: [
									await this.#options.taskPrompt({
										baseRef: context.baseRef,
										goal: context.goal,
										repositoryRoot: context.repositoryRoot,
										taskId: context.taskId,
									}),
								],
								additionalTools: [
									...this.#additionalTools(context),
									...this.#runtimeRestartTools(),
									...this.#toolCompressionTools(),
								],
								executor: this.#options.executor,
								...(worktreeTask.constraints.maxOutputBytes === undefined
									? {}
									: { maxOutputBytes: worktreeTask.constraints.maxOutputBytes }),
								model,
								modelRuntime: runtime,
								nativeTools,
								pathAllowlist: worktreeTask.constraints.pathAllowlist,
								repositoryPath: this.#options.repositoryRoot,
								sessionFile,
								thinkingLevel: agentSettings.thinkingLevel ?? "off",
								...(worktreeTask.constraints.timeoutMs === undefined
									? {}
									: { timeoutMs: worktreeTask.constraints.timeoutMs }),
								worktreePath: context.worktreePath,
								worktreeRoot: this.#options.worktreeRoot,
							});
						})();
		const native: NativeSession = {
			activeRun: undefined,
			agentDir,
			agentSettingsSignature: signature,
			durableConversationId: context.durableConversationId,
			session: {
				abort: async () => {
					await runner.abort();
				},
				dispose: async () => {
					await runner.dispose();
				},
				isStreaming: () => runner.session.isStreaming,
				queue: async (text, behavior) => {
					await runner.session.prompt(text, { streamingBehavior: behavior });
				},
				run: async (text) => await runner.run(text),
				runner,
				subscribe: (listener) => runner.subscribe(listener),
				supportsInlineSteer: true,
			},
			sessionFile,
			taskId: context.taskId,
			workspaceKind: context.workspaceKind,
			worktreePath: context.worktreePath,
		};
		this.#sessions.set(context.sessionId, native);
		return native;
	}

	async #resolveModel(settings: ConversationAgentSettings): Promise<{
		readonly model: Model<Api>;
		readonly runtime: ModelRuntime;
	}> {
		if (settings.model === null || settings.model === undefined) {
			throw new Error("workspace_model_unavailable");
		}
		return await this.#options.resolveModel(settings.model);
	}

	#composePrompt(text: string, context: string | undefined): string {
		const attached = (context ?? "").trim();
		return attached.length === 0 ? text : `${attached}\n\n${text}`;
	}

	async #recentTranscript(
		sessionId: string,
		excludeMessageId: string | undefined,
	): Promise<string | undefined> {
		const database = this.#options.database();
		if (database === undefined) return undefined;
		const rows = await database
			.select({
				contentText: messages.contentText,
				direction: messages.direction,
				id: messages.id,
			})
			.from(messages)
			.where(eq(messages.conversationId, sessionId))
			.orderBy(asc(messages.seq), asc(messages.occurredAt), asc(messages.id));
		const lines: string[] = [];
		for (const row of rows) {
			if (excludeMessageId !== undefined && row.id === excludeMessageId) continue;
			const text = (row.contentText ?? "").trim();
			if (text.length === 0) continue;
			const role = row.direction === "outbound" ? "assistant" : "user";
			lines.push(`[${role}]\n${text}`);
		}
		if (lines.length === 0) return undefined;
		const joined = lines.slice(-20).join("\n\n");
		return joined.length <= 16_000 ? joined : joined.slice(-16_000);
	}

	/**
	 * Workspace surfaces already pass coding authorization before a native run starts. The
	 * coordinator owns intent, countdown hooks, and supervisor shutdown; these tools only schedule
	 * or cancel that durable work.
	 */
	#runtimeRestartTools(): ToolDefinition[] {
		const restart = this.#options.runtimeRestart;
		if (restart === undefined) return [];
		return [
			defineTool({
				description:
					"Schedule a graceful runtime restart from this governed workspace. The restart is durable and shows every chat the countdown before the supervisor stops and restarts the process.",
				execute: async (_id, args) => {
					const input = recordOf(args);
					const delaySeconds =
						typeof input.delaySeconds === "number"
							? input.delaySeconds
							: RUNTIME_RESTART_DEFAULT_DELAY_SECONDS;
					const mode = input.mode === "update" ? "update" : "restart";
					const reason =
						typeof input.reason === "string" && input.reason.trim().length > 0
							? input.reason.trim()
							: undefined;
					const status = await restart.schedule({
						delaySeconds,
						mode,
						...(reason === undefined ? {} : { reason }),
						requestedBy: "workspace-agent",
					});
					return toolResult(status);
				},
				label: "Runtime restart",
				name: "runtime_restart",
				parameters: Type.Object({
					delaySeconds: Type.Optional(
						Type.Integer({
							maximum: RUNTIME_RESTART_MAX_DELAY_SECONDS,
							minimum: 1,
						}),
					),
					mode: Type.Optional(Type.Union([Type.Literal("restart"), Type.Literal("update")])),
					reason: Type.Optional(
						Type.String({
							maxLength: RUNTIME_RESTART_MAX_REASON_LENGTH,
							minLength: 1,
						}),
					),
				}),
			}),
			defineTool({
				description:
					"Read the newest graceful restart intent, including whether it is scheduled, executing, or terminal.",
				execute: async () => toolResult(await restart.status()),
				label: "Runtime restart status",
				name: "runtime_restart_status",
				parameters: Type.Object({}),
			}),
			defineTool({
				description:
					"Cancel the active scheduled graceful restart. A restart that is already executing cannot be cancelled.",
				execute: async (_id, args) => {
					const input = recordOf(args);
					const reason =
						typeof input.reason === "string" && input.reason.trim().length > 0
							? input.reason.trim()
							: "cancelled from workspace";
					const cancelled = await restart.cancel(reason);
					return toolResult({ cancelled, restart: await restart.status() });
				},
				label: "Runtime restart cancel",
				name: "runtime_restart_cancel",
				parameters: Type.Object({
					reason: Type.Optional(
						Type.String({
							maxLength: RUNTIME_RESTART_MAX_REASON_LENGTH,
							minLength: 1,
						}),
					),
				}),
			}),
		];
	}

	#toolCompressionTools(): ToolDefinition[] {
		const service = this.#options.toolCompression?.();
		if (service === undefined) return [];
		return createWorkspaceToolCompressionTools(service);
	}

	/**
	 * Hygiene tools are bound to a spawned run identity in the workspace tags. A maintenance
	 * workspace without that identity (for example a tool-compression run) gets no hygiene tools,
	 * so it cannot mutate domain data by guessing a run id.
	 */
	#maintenanceTools(run: DataHygieneToolRun | undefined): ToolDefinition[] {
		if (run === undefined) return [];
		const memory = this.#options.memory?.();
		const service = this.#options.dataHygiene?.();
		if (memory === undefined || service === undefined) return [];
		return createMaintenanceDataHygieneTools({
			...(this.#options.audit === undefined ? {} : { audit: this.#options.audit }),
			memory,
			onBeforeWriteRun: async (input) => {
				await this.#options.prepareHygieneWriteRun?.(input);
			},
			run,
			service,
			...(() => {
				const port = this.#options.stickerHygiene?.();
				const tools = port === undefined ? undefined : this.#stickerHygieneTools(port);
				return tools === undefined ? {} : { sticker: tools };
			})(),
		});
	}

	#hygieneRun(tagsJson: string): DataHygieneToolRun | undefined {
		let tags: unknown;
		try {
			tags = JSON.parse(tagsJson) as unknown;
		} catch {
			return undefined;
		}
		if (!Array.isArray(tags)) return undefined;
		const tagList = tags.filter((tag): tag is string => typeof tag === "string");
		const runId = tagList
			.find((tag) => tag.startsWith("hygiene-run:"))
			?.slice("hygiene-run:".length);
		const dryRun = tagList.includes("hygiene-dry-run");
		const scope = tagList
			.map((tag) =>
				tag.startsWith("hygiene-scope:") ? tag.slice("hygiene-scope:".length) : undefined,
			)
			.find(
				(value): value is DataHygieneToolRun["scope"] =>
					value === "memory" || value === "sticker" || value === "runtime" || value === "all",
			);
		if (runId === undefined || runId.length === 0 || scope === undefined) return undefined;
		return { dryRun, runId, scope };
	}

	#stickerHygieneTools(
		port: DataHygieneStickerPort,
	): Parameters<typeof createMaintenanceDataHygieneTools>[0]["sticker"] {
		return {
			auditBatch: async ({ limit }) => ({
				candidates: await port.listHygieneCandidates(limit),
			}),
			retagBatch: async ({ dryRun, limit, runId }) => {
				const result = await port.reclassifyMissingSemantics({ dryRun, limit, runId });
				return {
					skipped: result.skipped ?? 0,
					updated: result.updated,
				};
			},
		};
	}

	#additionalTools(context: WorkspaceContext): ToolDefinition[] {
		return [
			defineTool({
				description:
					"Replace the workspace todo list. Use this to keep a multi-step coding plan visible; at most one item may be in_progress.",
				execute: async (_id, args) => {
					const input = recordOf(args);
					const items = Array.isArray(input.items) ? input.items : [];
					const todos = await this.#options.todos.replace(
						context.sessionId,
						items
							.map((item) => recordOf(item))
							.map((item) => {
								const status: WorkspaceTodoStatus | undefined =
									item.status === "pending" ||
									item.status === "in_progress" ||
									item.status === "completed" ||
									item.status === "cancelled"
										? item.status
										: undefined;
								return {
									content: typeof item.content === "string" ? item.content.trim() : "",
									...(status === undefined ? {} : { status }),
								};
							})
							.filter((item) => item.content.length > 0),
					);
					return toolResult({ todos });
				},
				label: "Workspace todos",
				name: "todo_write",
				parameters: Type.Object({
					items: Type.Array(
						Type.Object({
							content: Type.String(),
							status: Type.Optional(
								Type.Union([
									Type.Literal("pending"),
									Type.Literal("in_progress"),
									Type.Literal("completed"),
									Type.Literal("cancelled"),
								]),
							),
						}),
					),
				}),
			}),
			defineTool({
				description: "Read the current workspace todo list.",
				execute: async () =>
					toolResult({ todos: await this.#options.todos.list(context.sessionId) }),
				label: "Workspace todos",
				name: "todo_list",
				parameters: Type.Object({}),
			}),
			defineTool({
				description:
					"Read bounded context from a conversation the user referenced in this workspace.",
				execute: async (_id, args) => {
					const input = recordOf(args);
					const sessionId = String(input.sessionId ?? "");
					const references = await this.#options.references.list(context.sessionId);
					if (!references.some((reference) => reference.sessionId === sessionId)) {
						throw new Error("Session is not referenced by this workspace");
					}
					const messageId = typeof input.messageId === "string" ? input.messageId : undefined;
					return toolResult(
						await this.#options.references.render(context.sessionId, [
							{ ...(messageId === undefined ? {} : { messageId }), sessionId },
						]),
					);
				},
				label: "Referenced session",
				name: "session_context",
				parameters: Type.Object({
					messageId: Type.Optional(Type.String()),
					sessionId: Type.String(),
				}),
			}),
			defineTool({
				description: "Read the effective Git author/committer identity for server-owned commits.",
				execute: async () => {
					const identity = await this.#options.gitIdentity();
					return toolResult({
						author: identity,
						committer: identity,
					});
				},
				label: "Git identity",
				name: "workspace_git_identity",
				parameters: Type.Object({}),
			}),
		];
	}

	#sandboxTools(context: WorkspaceContext): ToolDefinition[] {
		return [
			defineTool({
				description:
					"Replace the sandbox todo list. Use this to keep a multi-step document/data task visible; at most one item may be in_progress.",
				execute: async (_id, args) => {
					const input = recordOf(args);
					const items = Array.isArray(input.items) ? input.items : [];
					const todos = await this.#options.todos.replace(
						context.sessionId,
						items
							.map((item) => recordOf(item))
							.map((item) => {
								const status: WorkspaceTodoStatus | undefined =
									item.status === "pending" ||
									item.status === "in_progress" ||
									item.status === "completed" ||
									item.status === "cancelled"
										? item.status
										: undefined;
								return {
									content: typeof item.content === "string" ? item.content.trim() : "",
									...(status === undefined ? {} : { status }),
								};
							})
							.filter((item) => item.content.length > 0),
					);
					return toolResult({ todos });
				},
				label: "Sandbox todos",
				name: "todo_write",
				parameters: Type.Object({
					items: Type.Array(
						Type.Object({
							content: Type.String(),
							status: Type.Optional(
								Type.Union([
									Type.Literal("pending"),
									Type.Literal("in_progress"),
									Type.Literal("completed"),
									Type.Literal("cancelled"),
								]),
							),
						}),
					),
				}),
			}),
			defineTool({
				description: "Read the current sandbox todo list.",
				execute: async () =>
					toolResult({ todos: await this.#options.todos.list(context.sessionId) }),
				label: "Sandbox todos",
				name: "todo_list",
				parameters: Type.Object({}),
			}),
		];
	}

	async #startRun(
		native: NativeSession,
		context: WorkspaceContext,
		prompt: string,
		messageId: string,
		runAnchor?: ConversationRunAnchor,
	): Promise<void> {
		const runs = this.#options.runs?.();
		const runId = runAnchor?.runId ?? randomUUID();
		if (runs !== undefined && runAnchor === undefined) {
			await runs
				.startRun({
					conversationId: context.sessionId,
					durableRunKey: runId,
					runId,
					triggerMessageId: messageId,
				})
				.catch(() => undefined);
		}
		const state: NativeRunState = {
			attempt: 1,
			conversationId: context.sessionId,
			durableConversationId: context.durableConversationId,
			draftTools: [],
			failure: undefined,
			model: undefined,
			partialText: undefined,
			partialThinking: undefined,
			retry: undefined,
			runId,
			sessionId: context.sessionId,
			settled: false,
			startedAtMs: Date.now(),
			thinkingSteps: [],
			tools: [],
			turns: 0,
		};
		let scheduled: ReturnType<typeof setTimeout> | undefined;
		const emit = (settled = false) => {
			if (settled) state.settled = true;
			this.#options.onLiveRun(context.sessionId, context.durableConversationId, snapshotOf(state));
		};
		const throttled = () => {
			const now = Date.now();
			const previous = this.#lastLiveAt.get(context.sessionId) ?? 0;
			if (now - previous >= WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS) {
				this.#lastLiveAt.set(context.sessionId, now);
				emit();
				return;
			}
			if (scheduled !== undefined) return;
			scheduled = setTimeout(
				() => {
					scheduled = undefined;
					this.#lastLiveAt.set(context.sessionId, Date.now());
					emit();
				},
				WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS - (now - previous),
			);
			scheduled.unref?.();
		};
		// Flush any pending snapshot immediately, so a finished tool is published with its
		// output before the next turn clears `state.tools`.
		const flushNow = () => {
			if (scheduled !== undefined) {
				clearTimeout(scheduled);
				scheduled = undefined;
			}
			emit();
		};
		const unsubscribe = native.session.subscribe((event) => {
			const message = "message" in event ? (event.message as PipeMessage | undefined) : undefined;
			if (event.type === "turn_start") {
				// Flush any pending snapshot from the ending turn before clearing per-turn state
				// so the timeline commits the previous round once without re-ingesting its thinking.
				if (scheduled !== undefined) flushNow();
				else if (state.tools.some((tool) => tool.status === "done")) emit();
				state.tools = state.tools.filter((tool) => tool.status !== "done");
				state.partialText = undefined;
				state.partialThinking = undefined;
				state.draftTools = [];
				state.turns += 1;
				throttled();
				return;
			}
			if (event.type === "turn_end") {
				// The turn is over: publish its finished tools before the next turn starts and
				// clears them, so the timeline always sees a `done` slot with its output.
				if (state.tools.some((tool) => tool.status === "done")) flushNow();
				return;
			}
			if (event.type === "message_update" && message?.role === "assistant") {
				state.model =
					typeof message.model === "string" && typeof message.provider === "string"
						? { modelId: message.model, providerId: message.provider }
						: state.model;
				state.partialText = textOfBlocks(message.content) || undefined;
				state.partialThinking = thinkingOfBlocks(message.content) || undefined;
				state.draftTools = (message.content ?? [])
					.filter((block) => block.type === "toolCall" && typeof block.id === "string")
					.map((block) => ({
						argumentsText: argumentsText(block.arguments),
						callId: block.id ?? "",
						toolName: block.name ?? "",
					}))
					.filter((tool) => tool.callId.length > 0 && tool.toolName.length > 0);
				throttled();
				return;
			}
			if (event.type === "tool_execution_start") {
				const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
				if (existing === undefined) {
					state.tools.push({
						argumentsText: argumentsText(event.args),
						callId: event.toolCallId,
						isError: false,
						output: "",
						status: "running",
						toolName: event.toolName,
					});
				} else {
					existing.status = "running";
				}
				state.draftTools = state.draftTools.filter((tool) => tool.callId !== event.toolCallId);
				throttled();
				return;
			}
			if (event.type === "tool_execution_update") {
				const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
				if (existing !== undefined) existing.output = liveToolResultText(event.partialResult);
				throttled();
				return;
			}
			if (event.type === "tool_execution_end") {
				const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
				if (existing !== undefined) {
					existing.output = liveToolResultText(event.result);
					existing.status = "done";
					existing.isError = event.isError === true;
				} else {
					// A tool can finish before its start is observed; record it so its result is
					// never dropped from the live view.
					state.tools.push({
						argumentsText: undefined,
						callId: event.toolCallId,
						isError: event.isError === true,
						output: liveToolResultText(event.result),
						status: "done",
						toolName: event.toolName,
					});
				}
				throttled();
				return;
			}
			if (event.type === "message_end" && message?.role === "assistant") {
				// Publish done tools before clearing the assistant drafts, so a tool that finished
				// just before the message ended is not lost with the round.
				if (state.tools.some((tool) => tool.status === "done")) flushNow();
				state.partialText = textOfBlocks(message.content) || state.partialText;
				state.partialThinking = thinkingOfBlocks(message.content) || state.partialThinking;
				state.draftTools = [];
				throttled();
			}
		});
		let assistantText = "";
		let aborted = false;
		let outputFiles: readonly WorkspaceProviderOutputFile[] | undefined;
		const run = (async () => {
			try {
				const result = await native.session.run(prompt, { messageId });
				assistantText = result.assistantText;
				aborted = result.aborted;
				outputFiles = result.outputFiles;
				if (result.aborted) state.failure = "aborted";
				await this.#persistAnswer(native, context, state, result);
			} catch (error) {
				state.failure = error instanceof Error ? error.message : String(error);
				this.#options.logger.warn("workspace native run failed", {
					error: state.failure,
					sessionId: context.sessionId,
				});
			} finally {
				if (scheduled !== undefined) clearTimeout(scheduled);
				unsubscribe();
				emit(true);
			}
		})();
		native.activeRun = run;
		void run.finally(() => {
			if (native.activeRun === run) native.activeRun = undefined;
			if (this.#options.onRunFinished !== undefined) {
				void Promise.resolve(
					this.#options.onRunFinished({
						aborted,
						assistantText,
						...(state.failure === undefined ? {} : { failure: state.failure }),
						...(outputFiles === undefined || outputFiles.length === 0 ? {} : { outputFiles }),
						sessionId: context.sessionId,
						taskId: context.taskId,
						workspaceKind: context.workspaceKind,
					}),
				).catch((error: unknown) => {
					this.#options.logger.warn("workspace run finished callback failed", {
						error: error instanceof Error ? error.message : String(error),
						sessionId: context.sessionId,
					});
				});
			}
		});
	}

	async #persistAnswer(
		native: NativeSession,
		context: WorkspaceContext,
		state: NativeRunState,
		result: PiWorkspaceRunResult & {
			readonly outputFiles?: readonly WorkspaceProviderOutputFile[];
		},
	): Promise<void> {
		const rawText = result.assistantText.trim();
		const outputFiles = result.outputFiles ?? [];
		const text =
			rawText.length > 0
				? rawText
				: outputFiles.length > 0
					? outputFiles.map((file) => `[${file.fileName}]`).join(" ")
					: "";
		if (text.length === 0) return;
		const parts: Record<string, unknown>[] = [{ text, type: "text" }];
		for (const file of outputFiles) {
			parts.push({
				fileName: file.fileName,
				mediaId: file.mediaId,
				mimeType: file.mimeType,
				sizeBytes: file.sizeBytes,
				type: file.mimeType.startsWith("image/") ? "image" : "file",
			});
		}
		const database = this.#db();
		const entryId = `native-${randomUUID()}`;
		const now = new Date().toISOString();
		const runs = this.#options.runs?.();
		const anchor = await runs?.anchorForMessage({
			conversationId: context.sessionId,
			createIfMissing: true,
			durableRunKey: state.runId,
		});
		const seq = (await runs?.allocateSeq(context.sessionId)) ?? 0;
		const messageId = randomUUID();
		await database
			.insert(messages)
			.values({
				chatObjectId: context.chatObjectId,
				contentText: text,
				conversationId: context.sessionId,
				deliveryStatus: "sent",
				direction: "outbound",
				durableEntryId: entryId,
				id: messageId,
				ingestedAt: now,
				kind: "workspace",
				occurredAt: now,
				partsJson: JSON.stringify(parts),
				...(anchor === undefined ? {} : { runId: anchor.runId, segmentIndex: anchor.segmentIndex }),
				seq,
				senderDisplayName: "Tsukaima",
				senderExternalId: "tsukaima",
				updatedAt: now,
			})
			.onConflictDoNothing();
		await Promise.all([
			database
				.update(conversations)
				.set({ updatedAt: now })
				.where(eq(conversations.id, context.sessionId)),
			database
				.update(chatObjects)
				.set({ updatedAt: now })
				.where(eq(chatObjects.id, context.chatObjectId)),
		]);
		state.partialText = text;
		state.settled = true;
		this.#options.onLiveRun(context.sessionId, context.durableConversationId, snapshotOf(state));
		await this.#options.finalizeLiveRun(context.sessionId, entryId);
		await runs
			?.settleRun({
				conversationId: context.sessionId,
				finalMessageId: messageId,
				status: state.failure === undefined ? "completed" : "failed",
			})
			.catch(() => undefined);
		this.#options.emitAfterReply({
			channelId: null,
			chatObjectId: context.chatObjectId,
			deliveryStatus: "sent",
			entryId,
			sessionId: context.sessionId,
			text,
		});
		await this.#options.audit?.({
			action: "workspace.native.answer",
			actorKind: "agent",
			payload: {
				entryId,
				sessionFile: result.sessionFile ?? native.sessionFile,
				toolCalls: result.toolCalls,
				toolErrors: result.toolErrors,
			},
			result: "ok",
			targetId: context.sessionId,
			targetKind: "session",
		});
	}
}

export async function isWorkspaceWorktreeCheckout(path: string): Promise<boolean> {
	return await stat(join(path, ".git")).then(
		() => true,
		() => false,
	);
}
