import { delimiter, join, resolve } from "node:path";
import { createBwrapProcessExecutor, createDirectProcessExecutor } from "@tsukaima/coding";
import {
	TOOL_SEARCH_TOOL_NAME,
	ToolPolicyGate,
	type AgentSurface,
	type DurableExtension,
	type TanStackConversationHost,
} from "@tsukaima/core";
import { chatObjects, conversations, type TsukaimaDatabase } from "@tsukaima/db";
import {
	createPluginToolsExtension,
	type AuditEntry,
	type ToolInvocationContext,
} from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import type { RuntimeSettings } from "../runtime-settings.ts";
import {
	ADMIN_RUNTIME_TOOL_NAMES,
	authorizeAdminRuntimeToolCall,
	createAdminRuntimeToolsExtension,
} from "../services/admin-runtime-tools.ts";
import {
	ADMIN_SETTINGS_TOOL_NAMES,
	authorizeAdminSettingsToolCall,
	createAdminSettingsToolsExtension,
} from "../services/admin-settings-tools.ts";
import {
	CONSOLIDATED_ADMIN_TOOL_NAMES,
	createConsolidatedAdminToolsExtension,
} from "../services/admin-tools.ts";
import { createServerAuditSink } from "../services/auth-chain-factory.ts";
import { CODE_RUN_TOOL_NAME, createCodeRunToolRegistration } from "../services/code-run-tool.ts";
import type { MediaService } from "../services/media-service.ts";
import { SUBAGENT_TOOL_NAMES } from "../services/subagent-tools.ts";
import {
	CHAT_SELF_TUNE_TOOL_NAMES,
	createChatSelfTuneToolsExtension,
} from "../services/chat-self-tune-tools.ts";
import {
	CODING_AGENT_TOOL_NAMES,
	createCodingAgentToolsExtension,
} from "../services/coding-agent-tools.ts";
import type { ConversationPacingTracker } from "../services/conversation-pacing.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { DataHygieneService } from "../services/data-hygiene.ts";
import {
	DATA_HYGIENE_ADMIN_TOOL_NAMES,
	authorizeDataHygieneToolCall,
	createDataHygieneToolsExtension,
} from "../services/data-hygiene-tools.ts";
import { readGitIdentity } from "../services/git-identity.ts";
import type { GoalToolActivityEvent } from "../services/goals/goal-tool-activity.ts";
import { resolveCanonicalGoalOwnerUserId } from "../services/goals/goal-owner-resolution.ts";
import type { GoalService } from "../services/goals/goal-service.ts";
import { GOAL_TOOL_NAMES, createGoalToolsExtension } from "../services/goals/goal-tools.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import { PROMPT_TOOL_NAMES, createPromptTools } from "../services/prompt-tools.ts";
import type { PromptService } from "../services/prompts.ts";
import type { RestartCoordinator } from "../services/restart-coordinator.ts";
import type { ScheduleService } from "../services/schedule-service.ts";
import {
	SCHEDULE_TOOL_NAMES,
	createScheduleToolsExtension,
	type ResolveExternalScheduleSession,
} from "../services/schedule-tools.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import type { AgentTaskManager } from "../services/tasks/agent-task-manager.ts";
import { TASK_TOOL_NAMES } from "../services/tasks/task-tools.ts";
import type { ToolCompressionService } from "../services/tool-compression.ts";
import {
	TOOL_COMPRESSION_ADMIN_TOOL_NAMES,
	authorizeToolCompressionToolCall,
	createToolCompressionToolsExtension,
} from "../services/tool-compression-tools.ts";
import {
	authorizeSandboxToolCall,
	authorizeWorkspaceToolCall,
} from "../services/workspace-authorization.ts";
import type { WorkspaceReferenceService } from "../services/workspace-references.ts";
import type { WorkspaceSqlService } from "../services/workspace-sql.ts";
import type { WorkspaceTodoService } from "../services/workspace-todos.ts";
import {
	IM_WORKSPACE_DELEGATION_TOOL_NAMES,
	SANDBOX_WORKSPACE_TOOL_NAMES,
	WORKSPACE_TOOL_NAMES,
	createWorkspaceToolsExtension,
} from "../services/workspace-tools.ts";
import type { WorkspaceService } from "../services/workspace.ts";
import { resolveSessionIdForDurableConversation } from "./boot-storage.ts";
import { UNIFIED_RESERVED_TOOL_NAMES } from "./surface-tool-assembler.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

/**
 * Model names owned by built-in host extensions. Plugin shorthands must not shadow these, and
 * the plugin host and plugin-tools extension must allocate from the same reserved set.
 */
export function reservedModelToolNames(): readonly string[] {
	return [
		TOOL_SEARCH_TOOL_NAME,
		...PROMPT_TOOL_NAMES,
		...SCHEDULE_TOOL_NAMES,
		...CODING_AGENT_TOOL_NAMES,
		...WORKSPACE_TOOL_NAMES,
		...ADMIN_RUNTIME_TOOL_NAMES,
		...ADMIN_SETTINGS_TOOL_NAMES,
		...TOOL_COMPRESSION_ADMIN_TOOL_NAMES,
		...DATA_HYGIENE_ADMIN_TOOL_NAMES,
		...CHAT_SELF_TUNE_TOOL_NAMES,
		...GOAL_TOOL_NAMES,
		...CONSOLIDATED_ADMIN_TOOL_NAMES,
		CODE_RUN_TOOL_NAME,
		...SUBAGENT_TOOL_NAMES,
		...TASK_TOOL_NAMES,
		...UNIFIED_RESERVED_TOOL_NAMES,
	];
}

export interface LifecycleToolExtensions {
	readonly adminRuntimeToolsExtension: DurableExtension;
	readonly adminSettingsToolsExtension: DurableExtension;
	readonly chatSelfTuneToolsExtension: DurableExtension;
	readonly codeRunToolsExtension: DurableExtension;
	readonly codingAgentToolsExtension: DurableExtension;
	readonly consolidatedAdminToolsExtension: DurableExtension;
	readonly dataHygieneToolsExtension: DurableExtension;
	readonly goalToolsExtension: DurableExtension;
	readonly scheduleToolsExtension: DurableExtension;
	readonly toolCompressionToolsExtension: DurableExtension;
	readonly workspaceToolsExtension: DurableExtension;
}

export function createLifecycleToolExtensions(input: {
	readonly activeModelProviderId: () => string | undefined;
	readonly applyRuntimeSettings: (settings: RuntimeSettings) => Promise<void>;
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly config: TsukaimaConfig;
	readonly conversationPacing: ConversationPacingTracker;
	readonly conversationPolicy: ConversationPolicyService;
	readonly dataHygiene: DataHygieneService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly goals: GoalService;
	readonly media?: MediaService | undefined;
	readonly pluginHost: PluginHost;
	readonly promptHooks: PromptHookService;
	readonly resolveExternalScheduleSession?: ResolveExternalScheduleSession | undefined;
	readonly restartCoordinator: RestartCoordinator;
	readonly resolveOriginRunId?: ((durableConversationId: string) => string | undefined) | undefined;
	readonly runtimeLog: Logger;
	readonly schedules: ScheduleService;
	readonly sessionMessaging: SessionMessagingService;
	readonly setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
	readonly taskManager?: AgentTaskManager | undefined;
	readonly toolCompression: ToolCompressionService;
	readonly turnAuth: TurnAuthTracker;
	readonly updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => Promise<void>;
	readonly workspace: WorkspaceService;
	readonly workspaceReferences: WorkspaceReferenceService;
	readonly workspaceSql: WorkspaceSqlService;
	readonly workspaceTodos: WorkspaceTodoService;
}): LifecycleToolExtensions {
	const resolveSessionId = (durableConversationId: string): Promise<string | undefined> =>
		resolveSessionIdForDurableConversation(input.domainDatabase(), durableConversationId);

	const scheduleToolsExtension = createScheduleToolsExtension({
		adminPrincipal: (conversationId, turn) =>
			input.turnAuth.scheduleAdminPrincipal(conversationId, turn),
		audit: input.audit,
		logger: input.runtimeLog,
		messaging: input.sessionMessaging,
		...(input.resolveExternalScheduleSession === undefined
			? {}
			: { resolveExternalSession: input.resolveExternalScheduleSession }),
		resolveSessionId,
		scheduledTurn: (conversationId) => input.turnAuth.boundScheduledTurn(conversationId),
		schedules: input.schedules,
	});

	const imDelegationTools = new Set<string>(IM_WORKSPACE_DELEGATION_TOOL_NAMES);
	const sandboxTools = new Set<string>(SANDBOX_WORKSPACE_TOOL_NAMES);
	const workspaceToolsExtension = createWorkspaceToolsExtension({
		audit: input.audit,
		authorizeCaller: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			const isImChat = caller.chatKind === "private" || caller.chatKind === "group";
			let policy: { readonly workspaceDelegationEnabled: boolean } | undefined;
			if (isImChat && caller.domainConversationId !== undefined) {
				try {
					policy = await input.conversationPolicy.effectivePolicy(caller.domainConversationId);
				} catch (error) {
					input.runtimeLog.warn("workspace tool policy read failed; denying caller", {
						conversationId: durableConversationId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return authorizeWorkspaceToolCall({
				caller,
				delegationToolNames: imDelegationTools,
				policy,
				toolName,
			});
		},
		authorizeSandboxCaller: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			let policy: { readonly sandboxWorkspaceEnabled: boolean } | undefined;
			if (caller.domainConversationId !== undefined && sandboxTools.has(toolName)) {
				try {
					policy = await input.conversationPolicy.effectivePolicy(caller.domainConversationId);
				} catch (error) {
					input.runtimeLog.warn("sandbox tool policy read failed; denying caller", {
						conversationId: durableConversationId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return authorizeSandboxToolCall({ caller, policy, toolName });
		},
		gitIdentity: () => readGitIdentity(input.domainDatabase()),
		logger: input.runtimeLog,
		messaging: input.sessionMessaging,
		promptHooks: input.promptHooks,
		resolveSessionId,
		schedules: input.schedules,
		workspace: input.workspace,
	});

	const codingAgentToolsExtension = createCodingAgentToolsExtension({
		audit: input.audit,
		authorize: async (durableConversationId) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			const chatKind = caller.chatKind;
			if (chatKind !== "workspace") {
				return {
					allowed: false,
					reason:
						chatKind === "private" || chatKind === "group"
							? "im_tool_not_permitted"
							: "coding_tools_require_workspace",
				};
			}
			const sessionId = caller.domainConversationId;
			if (sessionId === undefined) {
				return { allowed: false, reason: "session_not_found" };
			}
			const policy = await input.conversationPolicy.effectivePolicy(sessionId);
			if (policy.capabilities.includes("coding") !== true) {
				return { allowed: false, reason: "coding_capability_required" };
			}
			return { allowed: true };
		},
		logger: input.runtimeLog,
		messaging: input.sessionMessaging,
		references: input.workspaceReferences,
		resolveSessionId,
		sql: input.workspaceSql,
		todos: input.workspaceTodos,
	});

	const configuredSkillPaths = input.env.TSUKAIMA_SKILLS_PATHS?.trim();
	const adminSkillRoots =
		configuredSkillPaths === undefined || configuredSkillPaths.length === 0
			? []
			: configuredSkillPaths
					.split(new RegExp(`[${delimiter === ";" ? ";" : ":"}\r\n]+`, "u"))
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0)
					.map((entry) => resolve(process.cwd(), entry));
	const dataRoot = resolve(input.config.dataDir);
	// Confine host roots to files, skills, mcp, configured skill paths, and repositoryRoot;
	// never expose raw dataRoot (which contains SQLite databases and OAuth tokens).
	const adminAllowedRoots = [
		...new Set(
			[
				join(dataRoot, "skills"),
				join(dataRoot, "mcp"),
				join(dataRoot, "files"),
				...adminSkillRoots,
				input.config.repositoryRoot,
			].map((root) => resolve(root)),
		),
	];
	const adminRuntimeToolsExtension = createAdminRuntimeToolsExtension({
		audit: input.audit,
		authorize: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			return authorizeAdminRuntimeToolCall({ caller, toolName });
		},
		logger: input.runtimeLog,
		restart: input.restartCoordinator,
	});

	const availableModels = async () => {
		const activeProviderId = input.activeModelProviderId();
		const models = await input.pluginHost.listModels();
		const ordered =
			activeProviderId === undefined
				? models
				: [
						...models.filter((model) => model.providerId === activeProviderId),
						...models.filter((model) => model.providerId !== activeProviderId),
					];
		return ordered.map((model) => ({
			capabilities: [...model.capabilities],
			id: model.id,
			providerId: model.providerId,
			...(model.reasoning === undefined ? {} : { reasoningLevels: [...model.reasoning.levels] }),
		}));
	};
	const adminSettingsPlugins = {
		configViews: () => input.pluginHost.configViews(),
		list: () => input.pluginHost.list(),
		reload: (pluginId: string) => input.pluginHost.reload(pluginId),
		setEnabled: input.setPluginEnabled,
		updateConfig: input.updatePluginConfig,
	};
	const adminSettingsToolsExtension = createAdminSettingsToolsExtension({
		applyRuntimeSettings: input.applyRuntimeSettings,
		audit: input.audit,
		authorize: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			return authorizeAdminSettingsToolCall({ caller, toolName });
		},
		availableModels,
		database: input.domainDatabase,
		logger: input.runtimeLog,
		plugins: adminSettingsPlugins,
		policy: input.conversationPolicy,
		resolveSessionId,
	});

	const v2PolicyGate = new ToolPolicyGate({
		audit: createServerAuditSink(input.audit),
	});
	const resolveDynamicAuthChain = async (durableConversationId: string) => {
		const kind = await input.turnAuth.readConversationKind(durableConversationId);
		const surface: AgentSurface =
			kind === "workspace" ? "workspace" : kind === "goal" ? "goal" : "chat";
		return await input.turnAuth.buildAuthChain(durableConversationId, surface);
	};
	const consolidatedAdminToolsExtension = createConsolidatedAdminToolsExtension({
		audit: input.audit,
		config: {
			applyRuntimeSettings: input.applyRuntimeSettings,
			availableModels,
			database: input.domainDatabase,
			plugins: adminSettingsPlugins,
			policy: input.conversationPolicy,
			resolveSessionId,
		},
		gate: v2PolicyGate,
		host: {
			allowedRoots: adminAllowedRoots,
			dataDir: dataRoot,
			media: input.media,
			root: join(dataRoot, "mcp"),
		},
		logger: input.runtimeLog,
		resolveAuthChain: resolveDynamicAuthChain,
		runtime: {
			restart: input.restartCoordinator,
		},
	});
	const codeRunToolsExtension: DurableExtension = {
		name: "tsukaima-code-run",
		tools: [
			createCodeRunToolRegistration({
				allowAdminHostFallback: input.env.TSUKAIMA_CODE_RUN_ALLOW_HOST === "1",
				database: input.domainDatabase,
				directExecutor: createDirectProcessExecutor(),
				gate: v2PolicyGate,
				isolatedExecutor: createBwrapProcessExecutor(),
				logger: input.runtimeLog,
				...(input.media === undefined ? {} : { media: input.media }),
				resolveAuthChain: resolveDynamicAuthChain,
				...(input.resolveOriginRunId === undefined
					? {}
					: { resolveOriginRunId: input.resolveOriginRunId }),
				...(input.taskManager === undefined ? {} : { taskManager: input.taskManager }),
			}),
		],
	};

	const chatSelfTuneToolsExtension = createChatSelfTuneToolsExtension({
		audit: input.audit,
		logger: input.runtimeLog,
		onQuietUntilChanged: (durableConversationId, quietUntilMs) => {
			input.conversationPacing.setTemporaryQuiet(durableConversationId, quietUntilMs);
		},
		policy: input.conversationPolicy,
		promptHooks: input.promptHooks,
		resolveSession: async (durableConversationId) => {
			const database = input.domainDatabase();
			if (database === undefined) return undefined;
			const [row] = await database
				.select({
					chatKind: chatObjects.kind,
					id: conversations.id,
					sessionKind: conversations.kind,
				})
				.from(conversations)
				.leftJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
				.where(eq(conversations.durableConversationId, durableConversationId))
				.limit(1);
			if (row === undefined) return undefined;
			let isAdmin: boolean | undefined;
			try {
				const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
				isAdmin = caller.isAdmin;
			} catch (error) {
				input.runtimeLog.warn("chat self-tune admin check unavailable; denying global scope", {
					conversationId: durableConversationId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return {
				chatKind: row.chatKind ?? row.sessionKind,
				...(isAdmin === undefined ? {} : { isAdmin }),
				sessionId: row.id,
			};
		},
	});

	const toolCompressionToolsExtension = createToolCompressionToolsExtension({
		audit: input.audit,
		authorize: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			return authorizeToolCompressionToolCall({ caller, toolName });
		},
		logger: input.runtimeLog,
		service: input.toolCompression,
	});

	const dataHygieneToolsExtension = createDataHygieneToolsExtension({
		audit: input.audit,
		authorize: async (durableConversationId, toolName) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			return authorizeDataHygieneToolCall({ caller, toolName });
		},
		logger: input.runtimeLog,
		service: input.dataHygiene,
	});

	const goalToolsExtension = createGoalToolsExtension({
		audit: input.audit,
		logger: input.runtimeLog,
		resolveCaller: async (durableConversationId) => {
			const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
			const userId = await resolveCanonicalGoalOwnerUserId(input.domainDatabase, {
				...(caller.chatKind === undefined ? {} : { chatKind: caller.chatKind }),
				...(caller.channelId === undefined ? {} : { channelId: caller.channelId }),
				...(caller.senderPlatformId === undefined ? {} : { platformId: caller.senderPlatformId }),
				...(caller.domainConversationId === undefined
					? {}
					: { sessionId: caller.domainConversationId }),
			});
			return {
				...(caller.chatKind === undefined ? {} : { chatKind: caller.chatKind }),
				...(caller.isAdmin === undefined ? {} : { isAdmin: caller.isAdmin }),
				...(caller.senderPlatformId === undefined ? {} : { platformId: caller.senderPlatformId }),
				...(caller.domainConversationId === undefined
					? {}
					: { sessionId: caller.domainConversationId }),
				...(userId === undefined ? {} : { userId }),
			};
		},
		service: input.goals,
	});

	return {
		adminRuntimeToolsExtension,
		adminSettingsToolsExtension,
		chatSelfTuneToolsExtension,
		codeRunToolsExtension,
		codingAgentToolsExtension,
		consolidatedAdminToolsExtension,
		dataHygieneToolsExtension,
		goalToolsExtension,
		scheduleToolsExtension,
		toolCompressionToolsExtension,
		workspaceToolsExtension,
	};
}

export function buildDynamicHostExtensions(input: {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly conversationHost: TanStackConversationHost | undefined;
	readonly conversationPolicy: ConversationPolicyService;
	readonly extensions: LifecycleToolExtensions;
	readonly logger: Logger;
	/** Called when a model tool call starts and when it settles (Goal step supervision). */
	readonly onToolActivity?: ((activity: GoalToolActivityEvent) => void) | undefined;
	readonly pluginHost: PluginHost;
	readonly prompts: PromptService;
	readonly runtimeLog: Logger;
	readonly taskManager?: AgentTaskManager | undefined;
	readonly taskToolsExtension?: DurableExtension | undefined;
	readonly turnAuth: TurnAuthTracker;
}): readonly DurableExtension[] {
	const toolLog = input.logger.child("tsukaima::server::tools");
	const normalizeContext = (ctx: ToolInvocationContext): ToolInvocationContext => {
		if (ctx.conversationId !== undefined && input.turnAuth.isTaskWakeupTurn(ctx.conversationId)) {
			return { ...ctx, isAdmin: false };
		}
		return ctx;
	};
	const pluginTools =
		input.conversationHost === undefined
			? undefined
			: createPluginToolsExtension(
					() => input.pluginHost.tools(),
					async (name, toolInput, invocationContext: ToolInvocationContext = {}) => {
						const effectiveCtx = normalizeContext(invocationContext);
						const conversationId = effectiveCtx.conversationId;
						const startedAtMs = Date.now();
						const report = (event: Omit<GoalToolActivityEvent, "conversationId">): void => {
							if (conversationId !== undefined) {
								input.onToolActivity?.({ ...event, conversationId });
							}
						};
						report({ phase: "started", toolName: name });
						try {
							const result = await input.pluginHost.invokeTool(name, toolInput, effectiveCtx);
							report({
								durationMs: Math.max(0, Date.now() - startedAtMs),
								...(result.ok ? {} : { errorCode: result.reason }),
								ok: result.ok,
								phase: "finished",
								toolName: name,
							});
							return result;
						} catch (error) {
							report({
								durationMs: Math.max(0, Date.now() - startedAtMs),
								errorCode: "exception",
								ok: false,
								phase: "finished",
								toolName: name,
							});
							throw error;
						}
					},
					{
						audit: input.audit,
						debug: (message, fields) => {
							toolLog.debug(message, fields);
						},
						logger: (message, error) => {
							input.runtimeLog.warn(message, {
								error: error instanceof Error ? error.message : String(error),
							});
						},
						policyContext: (tool, context) =>
							input.pluginHost.toolPolicyContext(tool, normalizeContext(context)),
						reservedNames: reservedModelToolNames,
						...(input.taskManager === undefined ? {} : { taskExecutor: input.taskManager }),
						trace: (message, fields) => {
							toolLog.trace(message, fields);
						},
					},
				);
	return [
		createPromptTools(input.prompts, input.conversationPolicy, {
			authorize: async (durableConversationId, _toolName) => {
				const caller = await input.turnAuth.resolveToolCallerContext(durableConversationId);
				if (caller.chatKind === "webui") {
					return caller.isAdmin === false
						? { allowed: false, reason: "prompt_tool_access_denied" }
						: { allowed: true };
				}
				if (caller.chatKind === "workspace") {
					const sessionId = caller.domainConversationId;
					if (sessionId === undefined) {
						return { allowed: false, reason: "session_not_found" };
					}
					try {
						const policy = await input.conversationPolicy.effectivePolicy(sessionId);
						return policy.capabilities.includes("coding")
							? { allowed: true }
							: { allowed: false, reason: "coding_capability_required" };
					} catch {
						return { allowed: false, reason: "policy_unavailable" };
					}
				}
				if (
					(caller.chatKind === "private" || caller.chatKind === "group") &&
					caller.isAdmin === true &&
					caller.senderPlatformId !== undefined
				) {
					return { allowed: true };
				}
				return { allowed: false, reason: "prompt_tool_access_denied" };
			},
		}),
		...(pluginTools === undefined ? [] : [pluginTools]),
		input.extensions.workspaceToolsExtension,
		input.extensions.scheduleToolsExtension,
		input.extensions.codingAgentToolsExtension,
		input.extensions.adminRuntimeToolsExtension,
		input.extensions.adminSettingsToolsExtension,
		input.extensions.toolCompressionToolsExtension,
		input.extensions.dataHygieneToolsExtension,
		input.extensions.chatSelfTuneToolsExtension,
		input.extensions.goalToolsExtension,
		input.extensions.consolidatedAdminToolsExtension,
		input.extensions.codeRunToolsExtension,
		...(input.taskToolsExtension === undefined ? [] : [input.taskToolsExtension]),
	];
}
