import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	DomainCodingStore,
	WorktreeManager,
	createHostSandbox,
	createScratchBubblewrapSandbox,
} from "@tsukaima/coding";
import type { WorkspaceTaskStatus } from "@tsukaima/contracts";
import type {
	ModelPort,
	TanStackConversationHost,
	TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import { chatObjects, conversations, workspaceSessions, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import type { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import type { DataHygieneService } from "../services/data-hygiene.ts";
import { readGitIdentity } from "../services/git-identity.ts";
import type { HookBus } from "../services/hook-bus.ts";
import { readOneBotAdminConfig } from "../services/im-caller-context.ts";
import type { MediaService } from "../services/media-service.ts";
import type { MemoryService } from "../services/memory-service.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";
import type { PromptService } from "../services/prompts.ts";
import type { RestartCoordinator } from "../services/restart-coordinator.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import type { ToolCompressionService } from "../services/tool-compression.ts";
import {
	SANDBOX_TASK_CONSTRAINTS,
	WORKSPACE_NATIVE_TASK_CONSTRAINTS,
	WorkspaceNativeRunner,
	createModelPortTextAdapter,
	isWorkspaceWorktreeCheckout,
	type WorkspaceRunFinishedEvent,
} from "../services/workspace-native-runner.ts";
import { WorkspaceProposalService } from "../services/workspace-proposals.ts";
import type { RepositoryLockPort } from "../services/repository-lock.ts";
import type { WorkspaceReferenceService } from "../services/workspace-references.ts";
import type { WorkspaceTodoService } from "../services/workspace-todos.ts";
import { WorkspaceService } from "../services/workspace.ts";
import type { LifecycleModelRuntime } from "./model-runtime.ts";
import { createStickerHygienePort } from "./plugin-bindings.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";
import {
	WORKSPACE_COMPLETION_REQUEST_PREFIX,
	type LifecycleState,
	type WorkspaceCompletionPrincipal,
} from "./types.ts";

export interface LifecycleWorkspaceCoordinatorDeps {
	readonly aiProviders: () => AiProviderRegistry;
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly codingStore: DomainCodingStore;
	readonly config: TsukaimaConfig;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly conversationPolicy: ConversationPolicyService;
	readonly conversationRuns: ConversationRunService;
	readonly currentState: () => LifecycleState["state"];
	readonly dataHygiene: () => DataHygieneService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly harnessPersistence: () => TsukaimaPersistenceBundle | undefined;
	readonly hooks: HookBus;
	readonly media: MediaService;
	readonly memory: () => MemoryService;
	readonly modelOverride: ModelPort | undefined;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly pluginHost: () => PluginHost;
	readonly pluginSettings: () => PluginSettingsStore;
	readonly prompts: PromptService;
	readonly restartCoordinator: RestartCoordinator;
	readonly runtimeLog: Logger;
	readonly sessionMessaging: () => SessionMessagingService;
	readonly toolCompression: () => ToolCompressionService;
	readonly turnAuth: TurnAuthTracker;
	readonly workspaceReferences: WorkspaceReferenceService;
	readonly workspaceTodos: WorkspaceTodoService;
}

export class LifecycleWorkspaceCoordinator {
	private readonly workspaceWorktrees = new Map<string, WorktreeManager>();
	private readonly deps: LifecycleWorkspaceCoordinatorDeps;
	private workspaceService: WorkspaceService | undefined;

	constructor(deps: LifecycleWorkspaceCoordinatorDeps) {
		this.deps = deps;
	}

	createWorkspaceNativeRunner(): WorkspaceNativeRunner {
		const { config } = this.deps;
		const workspaceWorktreeRoot = join(config.dataDir, "worktrees");
		const sandboxWorkspaceRoot = join(config.dataDir, "sandbox-workspaces");
		const workspaceSandboxProvider = createHostSandbox({
			repositoryPath: config.repositoryRoot,
			worktreeRoot: workspaceWorktreeRoot,
		});
		const sandboxWorkspaceProvider = createScratchBubblewrapSandbox({
			sandboxRoot: sandboxWorkspaceRoot,
		});

		return new WorkspaceNativeRunner({
			agentDirRoot: join(config.dataDir, "workspace-agents"),
			audit: this.deps.audit,
			database: this.deps.domainDatabase,
			persistence: () => this.deps.harnessPersistence()?.persistence,
			emitAfterReply: (payload) => this.deps.hooks.emitDetached("after.reply", payload),
			ensureWorktree: async (taskId) => await this.ensureWorkspaceWorktree(taskId),
			executor: async () => await workspaceSandboxProvider(),
			sandboxExecutor: async () => await sandboxWorkspaceProvider(),
			gitIdentity: () => readGitIdentity(this.deps.domainDatabase()),
			logger: this.deps.runtimeLog,
			media: this.deps.media,
			runs: () => this.deps.conversationRuns,
			onLiveRun: (sessionId, durableConversationId, snapshot) => {
				this.deps.hooks.emitDetached("agent.activity", {
					...snapshot,
					conversationId: durableConversationId,
				});
				void this.deps.conversationRuns
					.observeRunSnapshot(sessionId, snapshot)
					.catch((error: unknown) => {
						this.deps.runtimeLog.warn("failed to persist workspace run rounds", {
							error: error instanceof Error ? error.message : String(error),
							sessionId,
						});
					});
			},
			onQueueChanged: (sessionId) => {
				this.deps.hooks.emitDetached("queue.changed", { sessionId });
			},
			onRunStarted: async (event) => {
				await this.workspaceService?.markRunStarted(event);
			},
			onRunFinished: async (event) => {
				const taskStatus = await this.workspaceService?.markRunFinished(event);
				if (event.aborted || event.recoverable === true || this.deps.currentState() !== "ready") {
					return;
				}
				await this.notifyWorkspaceParent(event, taskStatus);
			},
			authorizeCoding: async (sessionId) =>
				(await this.deps.conversationPolicy.effectivePolicy(sessionId)).capabilities.includes(
					"coding",
				),
			authorizeMaintenance: async (sessionId) =>
				(await this.deps.conversationPolicy.effectivePolicy(sessionId)).capabilities.includes(
					"maintenance",
				),
			authorizeSandbox: async (sessionId) =>
				(await this.deps.conversationPolicy.effectivePolicy(sessionId)).capabilities.includes(
					"sandbox",
				),
			references: this.deps.workspaceReferences,
			resolveAgentSettings: async (sessionId) => {
				const settings = await this.deps.conversationPolicy.agentSettingsForConversation(sessionId);
				if (settings.model !== null) return settings;
				const model = this.deps.conversationHost()?.defaultModelRef;
				return model === undefined ? settings : { ...settings, model };
			},
			resolveAdapter: async (ref) => {
				if (this.deps.modelOverride?.providerId !== ref.providerId) {
					const builtIn = await this.deps.aiProviders().resolveAdapter(ref);
					if (builtIn !== undefined) {
						return {
							adapter: builtIn.adapter,
							...(builtIn.contextWindow === undefined
								? {}
								: { contextWindow: builtIn.contextWindow }),
						};
					}
				}
				const port = await this.deps.modelRuntime.workspaceModelPort(ref.providerId);
				return createModelPortTextAdapter(port, ref);
			},
			resolveWorkspaceProvider: (providerId) =>
				this.deps.modelOverride?.providerId === providerId
					? undefined
					: this.deps.pluginHost().modelProvider(providerId),
			repositoryRoot: config.repositoryRoot,
			runtimeRestart: this.deps.restartCoordinator,
			sessionDirRoot: join(config.dataDir, "workspace-sessions"),
			sandboxRoot: sandboxWorkspaceRoot,
			sandboxPrompt: (s) =>
				`You are the dedicated Tsukaima isolated sandbox agent.\nYou work only inside a disposable scratch workspace with no network, no repository, and no host data.\nUser attachments staged for this task are under inputs/. Generated deliverables must be written under output/.\nFull bash commands (pipes, redirection, globs, and installed utilities) work inside this isolated offline sandbox; use write for larger scripts.\nNever claim to have sent a file yourself: the parent chat receives output media ids after the run.\nSandbox session id: ${s.sessionId}\nTask goal: ${s.goal ?? "(the current user request)"}`,
			taskPrompt: async (t) =>
				`You are the dedicated Tsukaima workspace coding agent.\nRepository root: ${t.repositoryRoot}\nCoding task id: ${t.taskId}\nBase revision: ${t.baseRef}\nTask goal: ${t.goal ?? "(the current user request)"}\n${await this.deps.prompts.render("workspace-task")}`,
			todos: this.deps.workspaceTodos,
			toolCompression: this.deps.toolCompression,
			dataHygiene: this.deps.dataHygiene,
			memory: this.deps.memory,
			stickerHygiene: () => createStickerHygienePort(this.deps.pluginHost()),
			prepareHygieneWriteRun: async (input) => this.deps.dataHygiene().prepareWriteRun(input),
			worktreeRoot: workspaceWorktreeRoot,
		});
	}

	createWorkspaceService(workspaceNative: WorkspaceNativeRunner): WorkspaceService {
		const service = new WorkspaceService({
			applyToolPolicy: async (sessionId, durableConversationId) => {
				const policy = await this.deps.conversationPolicy.effectivePolicy(sessionId);
				await this.deps.turnAuth.applySessionToolPolicy(durableConversationId, policy);
			},
			audit: this.deps.audit,
			coding: this.deps.codingStore,
			createTask: async (input) => await this.createWorkspaceTask(input),
			database: this.deps.domainDatabase,
			dataDir: this.deps.config.dataDir,
			host: this.deps.conversationHost,
			isRunning: (sessionId) => workspaceNative.isRunning(sessionId),
			logger: this.deps.runtimeLog,
			media: this.deps.media,
			messaging: this.deps.sessionMessaging(),
			onStatusChanged: (event) => {
				this.deps.hooks.emitDetached("workspace.status", event);
			},
			policy: this.deps.conversationPolicy,
			references: this.deps.workspaceReferences,
			repositoryRoot: this.deps.config.repositoryRoot,
			resolveModelRef: async (ref) => await this.deps.modelRuntime.resolveWorkspaceModelRef(ref),
			todos: this.deps.workspaceTodos,
		});
		this.workspaceService = service;
		return service;
	}

	createWorkspaceProposalService(
		workspaceNative: WorkspaceNativeRunner,
		repositoryLock?: RepositoryLockPort,
	): WorkspaceProposalService {
		return new WorkspaceProposalService({
			audit: this.deps.audit,
			coding: this.deps.codingStore,
			database: this.deps.domainDatabase,
			isRunning: (sessionId) => workspaceNative.isRunning(sessionId),
			logger: this.deps.runtimeLog,
			onStatusChanged: (event) => {
				this.deps.hooks.emitDetached("workspace.status", event);
			},
			repositoryLock,
			repositoryRoot: this.deps.config.repositoryRoot,
		});
	}

	async prepareNativeWorkspaceTurn(
		sessionId: string,
		input: {
			readonly references?:
				| readonly { readonly messageId?: string | undefined; readonly sessionId: string }[]
				| undefined;
			readonly text: string;
		},
	) {
		const database = this.deps.domainDatabase();
		if (database === undefined || this.workspaceService === undefined) return undefined;
		const [row] = await database
			.select({ taskId: workspaceSessions.taskId })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (row === undefined) return undefined;
		const { context } = await this.workspaceService.prepareNativeTurn(sessionId, {
			goal: input.text,
			...(input.references === undefined ? {} : { references: input.references }),
		});
		return context;
	}

	async createWorkspaceTask(input: {
		readonly baseRef: string;
		readonly goal: string;
		readonly sandbox?: boolean;
		readonly sourceConversationId: string;
	}): Promise<string> {
		const base =
			input.sandbox === true ? SANDBOX_TASK_CONSTRAINTS : WORKSPACE_NATIVE_TASK_CONSTRAINTS;
		const constraints = {
			allowedCommands: [...base.allowedCommands],
			maxOutputBytes: base.maxOutputBytes,
			pathAllowlist: [...base.pathAllowlist],
			timeoutMs: base.timeoutMs,
		};
		const task = await this.deps.codingStore.createTask({
			baseRef: input.baseRef,
			constraints,
			goal: input.goal,
			mode: "maintenance",
			sourceConversationId: input.sourceConversationId,
		});
		await this.deps.audit({
			action: "workspace.task.create",
			actorId: input.sourceConversationId,
			actorKind: "agent",
			payload: { baseRef: input.baseRef, goal: input.goal, mode: task.mode },
			result: "ok",
			targetId: task.id,
			targetKind: "coding-task",
		});
		return task.id;
	}

	async ensureWorkspaceWorktree(taskId: string): Promise<{
		readonly analysisOnly: boolean;
		readonly baseRef: string;
		readonly constraints: {
			readonly allowedCommands: readonly string[];
			readonly maxOutputBytes?: number;
			readonly pathAllowlist: readonly string[];
			readonly timeoutMs?: number;
		};
		readonly path: string;
	}> {
		const task = await this.deps.codingStore.getTask(taskId);
		if (task === null) throw new Error("workspace_task_not_found");
		const manager =
			this.workspaceWorktrees.get(task.id) ??
			new WorktreeManager({
				pathAllowlist: task.constraints.pathAllowlist,
				repositoryPath: this.deps.config.repositoryRoot,
				worktreeRoot: join(this.deps.config.dataDir, "worktrees"),
			});
		this.workspaceWorktrees.set(task.id, manager);
		const path = task.worktreePath ?? manager.pathFor(task.id);
		const checkoutExists = await isWorkspaceWorktreeCheckout(path);
		if (!checkoutExists) {
			await manager.create(task.id, task.baseRef);
		}
		if (task.worktreePath === undefined || !checkoutExists) {
			const latest = (await this.deps.codingStore.getTask(task.id)) ?? task;
			await this.deps.codingStore.updateTask(task.id, {
				timeline: [
					...latest.timeline,
					{
						atMs: Date.now(),
						detail: path,
						outcome: "success" as const,
						tool: "workspace.native.worktree",
					},
				],
				...(latest.status === "pending" ? { status: "in_progress" as const } : {}),
				worktreePath: path,
			});
		}
		return {
			analysisOnly: task.mode === "analysis",
			baseRef: task.baseRef,
			constraints: task.constraints,
			path,
		};
	}

	async notifyWorkspaceParent(
		event: WorkspaceRunFinishedEvent,
		taskStatus?: WorkspaceTaskStatus | null,
	): Promise<void> {
		const database = this.deps.domainDatabase();
		if (database === undefined || this.workspaceService === undefined) return;
		const [workspace] = await database
			.select({
				authChainSnapshotJson: workspaceSessions.authChainSnapshotJson,
				ownerUserId: workspaceSessions.ownerUserId,
				parentSessionId: workspaceSessions.parentSessionId,
				workspaceKind: workspaceSessions.workspaceKind,
			})
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, event.sessionId))
			.limit(1);
		const parentSessionId = workspace?.parentSessionId;
		if (parentSessionId === null || parentSessionId === undefined) return;
		const ownerUserId = workspace?.ownerUserId;
		const verifiedOwnerUserId =
			typeof ownerUserId === "string" && ownerUserId.trim().length > 0 ? ownerUserId : undefined;
		const summary = event.assistantText.trim();
		if ((workspace?.workspaceKind ?? event.workspaceKind) === "sandbox") {
			const completionRequestId = `${WORKSPACE_COMPLETION_REQUEST_PREFIX}${event.sessionId}:${randomUUID()}`;
			if (verifiedOwnerUserId !== undefined) {
				this.deps.turnAuth.registerCompletionPrincipal(completionRequestId, {
					forceAdmin: false,
					senderId: verifiedOwnerUserId,
				});
			}
			const outputFiles = await this.workspaceService.collectSandboxOutputs(event.sessionId);
			const resolvedStatus = taskStatus ?? (event.failure === undefined ? "completed" : "failed");
			const lines = [
				"[Sandbox workspace finished]",
				`sandboxSessionId: ${event.sessionId}`,
				`status: ${resolvedStatus}`,
				...(event.failure === undefined ? [] : [`error: ${event.failure}`]),
				...(summary.length === 0 ? [] : [`summary:\n${summary}`]),
				...(outputFiles.length === 0
					? []
					: [
							"outputFiles:",
							...outputFiles.map(
								(output) =>
									`- ${output.fileName} · mediaId=${output.mediaId} · ${output.mimeType} · ${output.sizeBytes} bytes`,
							),
						]),
				`Use sandbox_status({ sessionId: "${event.sessionId}" }) for details. When sending output files to the user, pass the listed mediaId values to onebot-napcat.send.`,
			];
			try {
				await this.deps.sessionMessaging().sendAgentMessage({
					deliveryMode: "follow-up",
					direction: "system",
					...(outputFiles.length === 0
						? {}
						: {
								parts: [
									{ text: lines.join("\n"), type: "text" as const },
									...outputFiles.map((output) => ({
										fileName: output.fileName,
										mediaId: output.mediaId,
										mimeType: output.mimeType,
										sizeBytes: output.sizeBytes,
										type: "file" as const,
									})),
								],
							}),
					requestId: completionRequestId,
					sessionId: parentSessionId,
					source: "session-tool",
					text: lines.join("\n"),
				});
			} catch (error) {
				this.deps.turnAuth.deleteCompletionPrincipal(completionRequestId);
				this.deps.runtimeLog.warn("failed to notify parent session of sandbox completion", {
					error: error instanceof Error ? error.message : String(error),
					parentSessionId,
					sandboxSessionId: event.sessionId,
				});
			}
			return;
		}
		const completionRequestId = `${WORKSPACE_COMPLETION_REQUEST_PREFIX}${event.sessionId}:${randomUUID()}`;
		let completionPrincipal: WorkspaceCompletionPrincipal | undefined;
		if (workspace?.authChainSnapshotJson != null) {
			// Workspaces carrying a persisted AuthChain snapshot notify parent chat as a
			// non-privileged notification principal (never re-synthesizing ambient forceAdmin).
			completionPrincipal = {
				forceAdmin: false,
				senderId: verifiedOwnerUserId ?? "workspace-notification",
			};
		} else if (verifiedOwnerUserId !== undefined) {
			completionPrincipal = { forceAdmin: true, senderId: verifiedOwnerUserId };
		} else {
			const [parent] = await database
				.select({
					chatKind: chatObjects.kind,
					chatPlatformConversationId: chatObjects.platformConversationId,
					conversationKind: conversations.kind,
					conversationPlatformConversationId: conversations.platformConversationId,
				})
				.from(conversations)
				.leftJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
				.where(eq(conversations.id, parentSessionId))
				.limit(1);
			const parentKind = parent?.chatKind ?? parent?.conversationKind;
			const parentPlatformConversationId =
				parent?.chatPlatformConversationId ?? parent?.conversationPlatformConversationId;
			if (
				parentKind === "private" &&
				typeof parentPlatformConversationId === "string" &&
				parentPlatformConversationId.trim().length > 0
			) {
				const adminConfig = await readOneBotAdminConfig(this.deps.pluginSettings());
				if (adminConfig.adminUsers.includes(parentPlatformConversationId)) {
					completionPrincipal = {
						forceAdmin: true,
						senderId: parentPlatformConversationId,
					};
				}
			}
		}
		if (completionPrincipal !== undefined) {
			this.deps.turnAuth.registerCompletionPrincipal(completionRequestId, completionPrincipal);
		}
		const outputFiles = event.outputFiles ?? [];
		const resolvedStatus = taskStatus ?? (event.failure === undefined ? "completed" : "failed");
		const lines = [
			"[Workspace subagent finished]",
			`workspaceSessionId: ${event.sessionId}`,
			`taskId: ${event.taskId}`,
			`status: ${resolvedStatus}`,
			...(event.failure === undefined ? [] : [`error: ${event.failure}`]),
			...(summary.length === 0 ? [] : [`summary:\n${summary}`]),
			...(outputFiles.length === 0
				? []
				: [
						"outputFiles:",
						...outputFiles.map(
							(output) =>
								`- ${output.fileName} · mediaId=${output.mediaId} · ${output.mimeType} · ${output.sizeBytes} bytes`,
						),
					]),
			`Use workspace_status({ sessionId: "${event.sessionId}" }) for proposals/details, and report the outcome to the user.`,
		];
		try {
			await this.deps.sessionMessaging().sendAgentMessage({
				deliveryMode: "follow-up",
				direction: "system",
				...(outputFiles.length === 0
					? {}
					: {
							parts: [
								{ text: lines.join("\n"), type: "text" as const },
								...outputFiles.map((output) => ({
									fileName: output.fileName,
									mediaId: output.mediaId,
									mimeType: output.mimeType,
									sizeBytes: output.sizeBytes,
									type: "file" as const,
								})),
							],
						}),
				requestId: completionRequestId,
				sessionId: parentSessionId,
				source: "session-tool",
				text: lines.join("\n"),
			});
		} catch (error) {
			this.deps.turnAuth.deleteCompletionPrincipal(completionRequestId);
			this.deps.runtimeLog.warn("failed to notify parent session of workspace completion", {
				error: error instanceof Error ? error.message : String(error),
				parentSessionId,
				workspaceSessionId: event.sessionId,
			});
		}
	}
}
