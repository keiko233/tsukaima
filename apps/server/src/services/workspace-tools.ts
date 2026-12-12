import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type { MessageDeliveryMode, ThinkingLevel } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record } from "../records.ts";
import type { GitIdentity } from "./git-identity.ts";
import type { PromptHookService } from "./prompt-hooks.ts";
import type { ScheduleService } from "./schedule-service.ts";
import type { SessionMessagingService } from "./session-messaging.ts";
import type { WorkspaceService } from "./workspace.ts";

export const WORKSPACE_TOOLS_EXTENSION_NAME = "tsukaima-workspace-tools";
export const WORKSPACE_GIT_IDENTITY_TOOL_NAME = "workspace_git_identity";
/** Workspace tools that must never be discoverable from chat, IM, task, or plugin surfaces. */
export const WORKSPACE_CODING_TOOL_NAMES = [WORKSPACE_GIT_IDENTITY_TOOL_NAME] as const;
/**
 * Governed delegation tools exposed to authorized IM conversations (`private`/`group` when
 * `policy.workspaceDelegationEnabled === true`). Strictly excludes coding tools and prompt hooks.
 */
export const IM_WORKSPACE_DELEGATION_TOOL_NAMES = [
	"workspace_spawn",
	"workspace_status",
	"workspace_send",
	"session_lookup",
] as const;
/** Isolated document/data workspaces available to ordinary private/group chat participants. */
export const SANDBOX_WORKSPACE_TOOL_NAMES = [
	"sandbox_spawn",
	"sandbox_status",
	"sandbox_send",
] as const;
export const WORKSPACE_TOOL_NAMES = [
	...IM_WORKSPACE_DELEGATION_TOOL_NAMES,
	...SANDBOX_WORKSPACE_TOOL_NAMES,
	"hook_schedule",
	"hook_list",
	...WORKSPACE_CODING_TOOL_NAMES,
] as const;

export interface WorkspaceCallerAuthorization {
	readonly allowed: boolean;
	readonly callerId?: string;
	readonly channelId?: string;
	readonly chatKind?: string;
	readonly isAdmin?: boolean;
	readonly platformConversationId?: string;
	readonly reason?: string;
	readonly sessionId?: string;
}

export interface WorkspaceToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	/**
	 * Fail-closed runtime authorization for workspace tools. For IM conversations (`private`/`group`),
	 * callers must satisfy BOTH `policy.workspaceDelegationEnabled === true` and trusted admin status.
	 */
	readonly authorizeCaller?: (
		durableConversationId: string,
		toolName: string,
	) => Promise<WorkspaceCallerAuthorization>;
	readonly authorizeSandboxCaller?: (
		durableConversationId: string,
		toolName: string,
	) => Promise<WorkspaceCallerAuthorization>;
	readonly gitIdentity: () => Promise<GitIdentity> | GitIdentity;
	readonly logger: Logger;
	readonly messaging: SessionMessagingService;
	readonly promptHooks: PromptHookService;
	readonly resolveSessionId: (durableConversationId: string) => Promise<string | undefined>;
	readonly schedules?: ScheduleService;
	readonly workspace: WorkspaceService;
}

function text(value: unknown): { output: { text: string; type: "text" }[] } {
	return {
		output: [
			{
				text: typeof value === "string" ? value : JSON.stringify(value),
				type: "text",
			},
		],
	};
}

function failure(error: unknown): {
	isError: true;
	output: { text: string; type: "text" }[];
} {
	return {
		isError: true,
		output: [
			{
				text: JSON.stringify({
					error: error instanceof Error ? error.message : String(error),
				}),
				type: "text",
			},
		],
	};
}

function stringValue(
	input: Record<string, unknown>,
	key: string,
	required = false,
): string | undefined {
	const value = input[key];
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (required) throw new Error(`${key} is required`);
	return undefined;
}

function thinkingLevel(value: unknown): ThinkingLevel | undefined {
	return value === "off" ||
		value === "minimal" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
		? value
		: undefined;
}

function deliveryMode(value: unknown): MessageDeliveryMode {
	return value === "interrupt" || value === "follow-up" || value === "steer" ? value : "steer";
}

function tool(input: {
	readonly description: string;
	readonly deferred?: boolean;
	readonly execute: DurableToolRegistration["execute"];
	readonly name: string;
	readonly parameters: Record<string, unknown>;
	readonly surface: "chat" | "coding" | "both";
}): DurableToolRegistration {
	return {
		...(input.deferred === false ? {} : { deferred: true }),
		description: input.description,
		execute: input.execute,
		name: input.name,
		parameters: input.parameters,
		surface: input.surface,
	};
}

function callerPayload(
	conversationId: string,
	auth: WorkspaceCallerAuthorization | undefined,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		conversationId,
		...(auth?.sessionId === undefined ? {} : { originSessionId: auth.sessionId }),
		...(auth?.chatKind === undefined ? {} : { chatKind: auth.chatKind }),
		...(auth?.channelId === undefined ? {} : { channelId: auth.channelId }),
		...(auth?.platformConversationId === undefined
			? {}
			: { platformConversationId: auth.platformConversationId }),
		...(auth?.callerId === undefined ? {} : { callerId: auth.callerId }),
		...(auth?.isAdmin === undefined ? {} : { isAdmin: auth.isAdmin }),
		...extra,
	};
}

function auditAction(name: string): string {
	return (SANDBOX_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name)
		? `sandbox-tool.${name}`
		: `workspace-tool.${name}`;
}

/**
 * Host-owned tools shared by chat and workspace sessions. Visibility is filtered per
 * conversation in the lifecycle; IM conversations only receive `IM_WORKSPACE_DELEGATION_TOOL_NAMES`
 * when `policy.workspaceDelegationEnabled === true`, and runtime execution additionally verifies
 * trusted admin identity fail-closed.
 */
export function createWorkspaceToolsExtension(options: WorkspaceToolsOptions): DurableExtension {
	const resolveCurrentSession = async (durableConversationId: string): Promise<string> => {
		const sessionId = await options.resolveSessionId(durableConversationId);
		if (sessionId === undefined)
			throw new Error("Current session is not mapped to a domain session");
		return sessionId;
	};
	const audit = async (entry: AuditEntry): Promise<void> => {
		try {
			await options.audit?.(entry);
		} catch (error) {
			options.logger.warn("workspace tool audit failed", {
				error: error instanceof Error ? error.message : String(error),
				tool: entry.action,
			});
		}
	};
	const run = async <T>(
		name: string,
		conversationId: string,
		body: (auth: WorkspaceCallerAuthorization | undefined) => Promise<T>,
		extraAudit?: (result: T) => Record<string, unknown>,
		authorize: WorkspaceToolsOptions["authorizeCaller"] = options.authorizeCaller,
	): Promise<
		| { output: { text: string; type: "text" }[] }
		| {
				isError: true;
				output: { text: string; type: "text" }[];
		  }
	> => {
		let auth: WorkspaceCallerAuthorization | undefined;
		if (authorize !== undefined) {
			try {
				auth = await authorize(conversationId, name);
			} catch (error) {
				const reason = error instanceof Error ? error.message : "authorization_check_failed";
				await audit({
					action: auditAction(name),
					actorId: "unknown",
					actorKind: "agent",
					payload: { conversationId, reason },
					reason,
					result: "denied",
					targetKind: "workspace-tool",
				});
				return failure(new Error(reason));
			}
			if (!auth.allowed) {
				const reason = auth.reason ?? "workspace_delegation_denied";
				await audit({
					action: auditAction(name),
					actorId: auth.callerId ?? "unknown",
					actorKind: auth.callerId === undefined ? "agent" : "user",
					payload: callerPayload(conversationId, auth, { reason }),
					reason,
					result: "denied",
					...(auth.sessionId === undefined ? {} : { targetId: auth.sessionId }),
					targetKind: "workspace-tool",
				});
				options.logger.warn("workspace tool denied", {
					callerId: auth.callerId ?? null,
					chatKind: auth.chatKind ?? null,
					conversationId,
					reason,
					tool: name,
				});
				return failure(new Error(reason));
			}
		}
		const isImCaller = auth?.chatKind === "private" || auth?.chatKind === "group";
		try {
			const result = await body(auth);
			await audit({
				action: auditAction(name),
				...(isImCaller && auth?.callerId !== undefined ? { actorId: auth.callerId } : {}),
				actorKind: isImCaller && auth?.callerId !== undefined ? "user" : "agent",
				payload: callerPayload(conversationId, auth, extraAudit?.(result)),
				result: "ok",
				...(auth?.sessionId === undefined ? {} : { targetId: auth.sessionId }),
				targetKind: "workspace-tool",
			});
			return text(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await audit({
				action: auditAction(name),
				...(isImCaller && auth?.callerId !== undefined ? { actorId: auth.callerId } : {}),
				actorKind: isImCaller && auth?.callerId !== undefined ? "user" : "agent",
				payload: callerPayload(conversationId, auth),
				reason: message,
				result: "failed",
				...(auth?.sessionId === undefined ? {} : { targetId: auth.sessionId }),
				targetKind: "workspace-tool",
			});
			options.logger.warn("workspace tool failed", {
				conversationId,
				error: message,
				tool: name,
			});
			return failure(error);
		}
	};

	const spawn = tool({
		deferred: false,
		description:
			"Spawn a governed workspace session to inspect, patch, test, or propose a change in Tsukaima's running repository. Use this when the user reports a bug or asks for a new capability, or when you discover a concrete self-improvement worth executing. The workspace runs independently; do not claim the code is already changed.",
		name: "workspace_spawn",
		parameters: {
			properties: {
				baseRef: { type: "string" },
				effort: {
					enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
					type: "string",
				},
				goal: { description: "Concrete engineering goal and acceptance criteria.", type: "string" },
				model: {
					description:
						"Optional model id from the chosen provider's catalog (defaults to that provider's default model).",
					type: "string",
				},
				modelProvider: {
					description:
						"Optional provider id (e.g. active provider or an ACP provider like 'acp:codex' / 'acp:antigravity'). Defaults to the active provider.",
					type: "string",
				},
			},
			required: ["goal"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			return run(
				"workspace_spawn",
				String(api.conversationId),
				async (auth) => {
					const sourceSessionId = await resolveCurrentSession(String(api.conversationId));
					const isImCaller = auth?.chatKind === "private" || auth?.chatKind === "group";
					const modelId = stringValue(input, "model");
					const modelProvider = stringValue(input, "modelProvider");
					const result = await options.workspace.spawnFromSession(sourceSessionId, {
						...(stringValue(input, "baseRef") === undefined
							? {}
							: { baseRef: stringValue(input, "baseRef")! }),
						goal: stringValue(input, "goal", true)!,
						...(modelId === undefined && modelProvider === undefined
							? {}
							: {
									model: {
										...(modelId === undefined ? {} : { modelId }),
										...(modelProvider === undefined ? {} : { providerId: modelProvider }),
									},
								}),
						...(isImCaller && auth?.callerId !== undefined
							? { requestedBy: `im-admin:${auth.callerId}` }
							: {}),
						...(thinkingLevel(input.effort) === undefined
							? {}
							: { thinking: thinkingLevel(input.effort)! }),
					});
					return {
						...result,
						parentSessionId: sourceSessionId,
						status: "spawned",
						next: "The workspace is running independently and the user has already received a delegation confirmation. End this turn without another user-facing message. Do not poll workspace_status unless the user asks for a status update or you are handling its completion notification.",
					};
				},
				(result) => ({
					spawnedSessionId: result.sessionId,
					taskId: result.taskId,
				}),
			);
		},
	});

	const status = tool({
		deferred: false,
		description:
			"Query a workspace coding task by workspace session id or task id. Returns status, goal, repo root, worktree, timeline, and proposals.",
		name: "workspace_status",
		parameters: {
			properties: {
				sessionId: { type: "string" },
				taskId: { type: "string" },
			},
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			return run("workspace_status", String(api.conversationId), async () => {
				const sessionId = stringValue(input, "sessionId");
				const taskId = stringValue(input, "taskId");
				if (sessionId === undefined && taskId === undefined) {
					const current = await resolveCurrentSession(String(api.conversationId));
					return await options.workspace.status({ sessionId: current });
				}
				return await options.workspace.status({
					...(sessionId === undefined ? {} : { sessionId }),
					...(taskId === undefined ? {} : { taskId }),
				});
			});
		},
	});

	const gitIdentity = tool({
		deferred: false,
		description:
			"Read the effective Git author and committer name and email Tsukaima applies to commits and governed worktree git commands. Read-only: it reports the server-owned identity, never .git config, credentials, or database rows.",
		name: WORKSPACE_GIT_IDENTITY_TOOL_NAME,
		parameters: { properties: {}, type: "object" },
		surface: "coding",
		async execute(_args, api) {
			return run(WORKSPACE_GIT_IDENTITY_TOOL_NAME, String(api.conversationId), async () => {
				const identity = await options.gitIdentity();
				return {
					author: { email: identity.email, name: identity.name },
					committer: { email: identity.email, name: identity.name },
				};
			});
		},
	});

	const send = tool({
		deferred: false,
		description:
			"Send a message to a workspace session. steer inserts after the current loop step, interrupt cancels the current generation, and follow-up waits for the turn to settle.",
		name: "workspace_send",
		parameters: {
			properties: {
				mode: { enum: ["steer", "interrupt", "follow-up"], type: "string" },
				sessionId: { type: "string" },
				text: { type: "string" },
			},
			required: ["sessionId", "text"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			return run(
				"workspace_send",
				String(api.conversationId),
				async () =>
					options.workspace.sendToWorkspace({
						deliveryMode: deliveryMode(input.mode),
						sessionId: stringValue(input, "sessionId", true)!,
						text: stringValue(input, "text", true)!,
					}),
				(result) => ({
					deliveryMode: result.deliveryMode,
					targetWorkspaceSessionId: result.sessionId,
				}),
			);
		},
	});

	const sandboxSpawn = tool({
		deferred: false,
		description:
			"Spawn an isolated sandbox workspace for real script or command execution, data processing, or file transformation inside an offline bash sandbox. The sandbox has no network, no repository, and no host data. Staged user attachments appear in inputs/; files written under output/ are returned as media artifacts. Do not spawn a sandbox just to obtain a local file path for an MCP tool: pass a mediaId or tsukaima://media/<mediaId> directly to tools that accept image, file, or media paths.",
		name: "sandbox_spawn",
		parameters: {
			properties: {
				effort: {
					enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
					type: "string",
				},
				fileNames: {
					description:
						"Attachment file names from this same chat (e.g. from [file: name]) to stage into inputs/. When both fileNames and mediaIds are omitted, recent file attachments from this caller are staged automatically.",
					items: { type: "string" },
					type: "array",
				},
				goal: {
					description: "Concrete document/data goal and the expected output file(s) under output/.",
					type: "string",
				},
				mediaIds: {
					description: "Media ids from this same chat turn/message to stage into inputs/.",
					items: { type: "string" },
					type: "array",
				},
				model: {
					description:
						"Optional model id from the chosen provider's catalog (defaults to that provider's default model).",
					type: "string",
				},
				modelProvider: {
					description:
						"Optional provider id (e.g. active provider or an ACP provider like 'acp:codex' / 'acp:antigravity'). Defaults to the active provider.",
					type: "string",
				},
			},
			required: ["goal"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			return run(
				"sandbox_spawn",
				String(api.conversationId),
				async (auth) => {
					const sourceSessionId = await resolveCurrentSession(String(api.conversationId));
					const mediaIds = Array.isArray(input.mediaIds)
						? input.mediaIds.filter((value): value is string => typeof value === "string")
						: [];
					const fileNames = Array.isArray(input.fileNames)
						? input.fileNames.filter((value): value is string => typeof value === "string")
						: [];
					const modelId = stringValue(input, "model");
					const modelProvider = stringValue(input, "modelProvider");
					const result = await options.workspace.spawnFromSession(sourceSessionId, {
						autoStageRecentFiles: mediaIds.length === 0 && fileNames.length === 0,
						...(fileNames.length === 0 ? {} : { fileNames }),
						...(modelId === undefined && modelProvider === undefined
							? {}
							: {
									model: {
										...(modelId === undefined ? {} : { modelId }),
										...(modelProvider === undefined ? {} : { providerId: modelProvider }),
									},
								}),
						goal: stringValue(input, "goal", true)!,
						...(mediaIds.length === 0 ? {} : { mediaIds }),
						...(auth?.callerId === undefined ? {} : { requestedBy: `im:${auth.callerId}` }),
						...(thinkingLevel(input.effort) === undefined
							? {}
							: { thinking: thinkingLevel(input.effort)! }),
						workspaceKind: "sandbox",
					});
					return {
						...result,
						next: "The sandbox agent is running. Use sandbox_status to read its reply and outputFiles, then sandbox_send for follow-up instructions.",
						parentSessionId: sourceSessionId,
						status: "spawned",
					};
				},
				(result) => ({ spawnedSessionId: result.sessionId, taskId: result.taskId }),
				options.authorizeSandboxCaller,
			);
		},
	});

	const sandboxStatus = tool({
		deferred: false,
		description:
			"Read an isolated sandbox workspace you own in this chat. Returns its reply, status, staged inputs, and output media artifacts.",
		name: "sandbox_status",
		parameters: {
			properties: { sessionId: { type: "string" } },
			required: ["sessionId"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			return run(
				"sandbox_status",
				String(api.conversationId),
				async (auth) => {
					const sourceSessionId = await resolveCurrentSession(String(api.conversationId));
					return await options.workspace.sandboxStatus({
						requester: {
							isAdmin: auth?.isAdmin === true,
							senderPlatformId: auth?.callerId,
						},
						sessionId: stringValue(input, "sessionId", true)!,
						sourceSessionId,
					});
				},
				undefined,
				options.authorizeSandboxCaller,
			);
		},
	});

	const sandboxSend = tool({
		deferred: false,
		description:
			"Send a follow-up instruction or interrupt to an isolated sandbox workspace you own in this chat. Optional fileNames or mediaIds from this same chat are staged into inputs/ for the sandbox.",
		name: "sandbox_send",
		parameters: {
			properties: {
				fileNames: {
					description: "Attachment file names from this same chat session to stage into inputs/.",
					items: { type: "string" },
					type: "array",
				},
				mediaIds: {
					description: "Media ids from this same chat session to stage into inputs/.",
					items: { type: "string" },
					type: "array",
				},
				mode: { enum: ["steer", "interrupt", "follow-up"], type: "string" },
				sessionId: { type: "string" },
				text: { type: "string" },
			},
			required: ["sessionId", "text"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			return run(
				"sandbox_send",
				String(api.conversationId),
				async (auth) => {
					const sourceSessionId = await resolveCurrentSession(String(api.conversationId));
					const mediaIds = Array.isArray(input.mediaIds)
						? input.mediaIds.filter((value): value is string => typeof value === "string")
						: [];
					const fileNames = Array.isArray(input.fileNames)
						? input.fileNames.filter((value): value is string => typeof value === "string")
						: [];
					return await options.workspace.sandboxSend({
						deliveryMode: deliveryMode(input.mode),
						...(fileNames.length === 0 ? {} : { fileNames }),
						...(mediaIds.length === 0 ? {} : { mediaIds }),
						requester: {
							isAdmin: auth?.isAdmin === true,
							senderPlatformId: auth?.callerId,
						},
						sessionId: stringValue(input, "sessionId", true)!,
						sourceSessionId,
						text: stringValue(input, "text", true)!,
					});
				},
				undefined,
				options.authorizeSandboxCaller,
			);
		},
	});

	const scheduleHook = tool({
		description:
			"Create a durable prompt hook. next-turn injects context before the next agent turn, after-restart submits a reserved turn on the next process boot, and at submits at an ISO time. Use after-restart when you tell a user you will return after maintenance.",
		name: "hook_schedule",
		parameters: {
			properties: {
				deliverAt: { description: "ISO timestamp for timing=at.", type: "string" },
				prompt: { type: "string" },
				sessionId: { description: "Defaults to the current session.", type: "string" },
				timing: { enum: ["next-turn", "after-restart", "at"], type: "string" },
			},
			required: ["prompt", "timing"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			return run("hook_schedule", String(api.conversationId), async () => {
				const currentSessionId = await resolveCurrentSession(String(api.conversationId));
				const targetSessionId = stringValue(input, "sessionId") ?? currentSessionId;
				await options.messaging.session(targetSessionId);
				const prompt = stringValue(input, "prompt", true)!;
				const timing = stringValue(input, "timing", true);
				if (timing === "next-turn") {
					return options.promptHooks.add({
						createdBy: "chat-agent",
						kind: "context",
						prompt,
						sourceSessionId: currentSessionId,
						targetSessionId,
					});
				}
				if (timing === "after-restart") {
					return options.promptHooks.add({
						afterRestart: true,
						createdBy: "chat-agent",
						kind: "resume",
						prompt,
						sourceSessionId: currentSessionId,
						status: "scheduled",
						targetSessionId,
					});
				}
				if (timing === "at") {
					const deliverAt = stringValue(input, "deliverAt", true)!;
					const deliverAtMs = Date.parse(deliverAt);
					if (!Number.isFinite(deliverAtMs)) throw new Error("deliverAt must be a valid ISO time");
					if (options.schedules !== undefined) {
						const schedule = await options.schedules.create({
							actionKind: "agent_turn",
							ownerId: "chat-agent",
							ownerKind: "agent",
							prompt,
							recurrence: { at: new Date(deliverAtMs).toISOString(), kind: "once" },
							source: "hook-compat",
							targetSessionId,
							timeZone: "UTC",
							title: "Scheduled follow-up",
						});
						return schedule;
					}
					const hook = await options.promptHooks.add({
						createdBy: "chat-agent",
						deliverAtMs,
						kind: "resume",
						prompt,
						sourceSessionId: currentSessionId,
						status: "scheduled",
						targetSessionId,
					});
					options.promptHooks.armResume(hook, (entry) =>
						options.messaging.dispatchResumeHook(entry),
					);
					return hook;
				}
				throw new Error("timing must be next-turn, after-restart, or at");
			});
		},
	});

	const lookupSessions = tool({
		deferred: false,
		description:
			"Find WebUI chat, workspace, or external session ids by title. Use this before targeting another conversation with workspace_send or hook_schedule.",
		name: "session_lookup",
		parameters: {
			properties: {
				limit: { maximum: 25, minimum: 1, type: "integer" },
				query: { type: "string" },
			},
			required: ["query"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			return run("session_lookup", String(api.conversationId), async () => ({
				sessions: await options.messaging.searchSessions(
					stringValue(input, "query", true)!,
					typeof input.limit === "number" ? input.limit : 10,
				),
			}));
		},
	});

	const listHooks = tool({
		description: "List pending context, runtime, and resume hooks for this session.",
		name: "hook_list",
		parameters: {
			properties: { includeFinished: { type: "boolean" } },
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			return run("hook_list", String(api.conversationId), async () => {
				const sessionId = await resolveCurrentSession(String(api.conversationId));
				return {
					hooks: await options.promptHooks.list({
						includeFinished: input.includeFinished === true,
						sessionId,
					}),
				};
			});
		},
	});

	return {
		name: WORKSPACE_TOOLS_EXTENSION_NAME,
		tools: [
			spawn,
			status,
			gitIdentity,
			send,
			sandboxSpawn,
			sandboxStatus,
			sandboxSend,
			lookupSessions,
			scheduleHook,
			listHooks,
		],
	};
}
