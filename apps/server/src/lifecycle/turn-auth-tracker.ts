import type {
	AdmittedTurn,
	AgentSurface,
	AuthChain,
	AuthPreToolHook,
	TanStackConversationHost,
} from "@tsukaima/core";
import { buildRootAuthChainFromCaller } from "../services/auth-chain-factory.ts";
import { chatObjects, conversations, type TsukaimaDatabase } from "@tsukaima/db";
import { eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import { resolveImCallerContext } from "../services/im-caller-context.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import type { PromptService } from "../services/prompts.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import {
	SCHEDULE_OCCURRENCE_REQUEST_PREFIX,
	type SchedulePrincipal,
	type ScheduleService,
	type ScheduledTurn,
} from "../services/schedule-service.ts";
import { computeOmittedSessionTools } from "../services/session-tool-policy.ts";
import { TASK_WAKEUP_REQUEST_PREFIX } from "../services/tasks/task-wakeup-dispatcher.ts";
import { isGoalDeviceShellTool } from "./goal-shell-guard.ts";
import {
	WORKSPACE_COMPLETION_REQUEST_PREFIX,
	type TurnSenderBinding,
	type WorkspaceCompletionPrincipal,
} from "./types.ts";

export interface TurnAuthTrackerDeps {
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly conversationPolicy: () => ConversationPolicyService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly pluginHost: () => PluginHost;
	readonly pluginSettings: () => PluginSettingsStore;
	readonly promptHooks: () => PromptHookService;
	readonly prompts: () => PromptService;
	readonly replyDispatcher: () => ReplyDispatcher;
	readonly runtimeLog: Logger;
	readonly schedules: () => ScheduleService;
	readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
}

/**
 * Tracks per-turn bound senders, scheduled principals, workspace completion principals, and
 * fail-closed model tool access filters across durable conversations.
 */
export class TurnAuthTracker {
	readonly turnSenders = new Map<string, Map<string, TurnSenderBinding>>();
	readonly workspaceCompletionPrincipals = new Map<string, WorkspaceCompletionPrincipal>();
	private readonly goalPrincipals = new Map<
		string,
		{
			readonly allowDeviceShell: boolean | undefined;
			readonly isAdmin: boolean;
			readonly senderId: string | null;
		}
	>();
	private readonly sessionKindByDurableId = new Map<string, string>();
	private readonly deps: TurnAuthTrackerDeps;

	constructor(deps: TurnAuthTrackerDeps) {
		this.deps = deps;
	}

	registerCompletionPrincipal(
		completionRequestId: string,
		principal: WorkspaceCompletionPrincipal,
	): void {
		this.workspaceCompletionPrincipals.set(completionRequestId, principal);
	}

	deleteCompletionPrincipal(completionRequestId: string): void {
		this.workspaceCompletionPrincipals.delete(completionRequestId);
	}

	/**
	 * Freezes the Goal owner's verified identity for the Goal's own session. Background Goal
	 * turns have no ambient IM sender, so device and elevated tools must resolve this snapshot
	 * instead of falling back to an unauthenticated `goal` conversation.
	 */
	registerGoalPrincipal(
		durableConversationId: string,
		principal: {
			readonly allowDeviceShell?: boolean | undefined;
			readonly isAdmin: boolean;
			readonly senderId: string | null;
		},
	): void {
		this.goalPrincipals.set(durableConversationId, {
			allowDeviceShell: principal.allowDeviceShell,
			isAdmin: principal.isAdmin,
			senderId: principal.senderId,
		});
	}

	/**
	 * Returns a verified admin principal for an admin-owned Goal conversation so plugin tools
	 * executed inside the Goal receive `isAdmin: true`, while non-admin Goals remain fail-closed.
	 * When the Goal's persisted AuthChainSnapshot denies `device.shell` / `device_exec`, shell
	 * tools fail closed while approved `device_act` steps keep the admin principal.
	 */
	goalAdminPrincipal(
		durableConversationId: string,
		toolName?: string,
	): SchedulePrincipal | undefined {
		const principal = this.goalPrincipals.get(durableConversationId);
		if (principal?.isAdmin !== true) return undefined;
		if (principal.allowDeviceShell === false && isGoalDeviceShellTool(toolName)) {
			return undefined;
		}
		return { admin: true, id: principal.senderId ?? "goal-admin", kind: "im" };
	}

	clearCompletionPrincipals(): void {
		this.workspaceCompletionPrincipals.clear();
	}

	hasConversationBinding(durableConversationId: string): boolean {
		return this.turnSenders.has(durableConversationId);
	}

	/**
	 * Bind the triggering inbound sender to a newly admitted turn. Bindings are keyed by the
	 * submission request id, so settlement removes exactly one turn and never shifts another
	 * turn's sender.
	 */
	noteTurnSender(
		turn: Pick<
			AdmittedTurn,
			"conversationId" | "senderExternalId" | "submissionRequestId" | "whenBusy"
		>,
	): void {
		const durableConversationId = turn.conversationId;
		const scheduled = turn.submissionRequestId.startsWith(SCHEDULE_OCCURRENCE_REQUEST_PREFIX);
		const taskWakeup = turn.submissionRequestId.startsWith(TASK_WAKEUP_REQUEST_PREFIX);
		const completion = turn.submissionRequestId.startsWith(WORKSPACE_COMPLETION_REQUEST_PREFIX)
			? this.workspaceCompletionPrincipals.get(turn.submissionRequestId)
			: undefined;
		const sender = taskWakeup
			? null
			: completion !== undefined
				? completion.senderId
				: scheduled ||
					  turn.senderExternalId === undefined ||
					  turn.senderExternalId.trim().length === 0
					? null
					: turn.senderExternalId;
		const workspaceCompletionAdmin = completion?.forceAdmin;
		let entries = this.turnSenders.get(durableConversationId);
		if (entries === undefined) {
			entries = new Map();
			this.turnSenders.set(durableConversationId, entries);
		}
		// A steer joins the run that is already working. When the steer comes from another speaker
		// (or from no human at all), the merged run is mixed-speaker: every entry fails closed so
		// neither speaker's admin status can authorize the other's tool call.
		const mixedSteer =
			turn.whenBusy === "steer" &&
			[...entries.values()].some((bound) => bound.sender === null || bound.sender !== sender);
		if (mixedSteer) {
			const headRequestId = entries.keys().next().value;
			for (const [submissionRequestId, binding] of entries) {
				if (
					(binding.scheduled ||
						binding.taskWakeup ||
						submissionRequestId.startsWith(WORKSPACE_COMPLETION_REQUEST_PREFIX)) &&
					submissionRequestId !== headRequestId
				) {
					continue;
				}
				entries.set(submissionRequestId, {
					sender: null,
					scheduled: false,
					workspaceCompletionAdmin: false,
					mixedSteerTainted: true,
				});
			}
			entries.set(turn.submissionRequestId, {
				sender: null,
				scheduled: false,
				workspaceCompletionAdmin: false,
				mixedSteerTainted: true,
			});
			return;
		}
		entries.set(turn.submissionRequestId, {
			sender,
			scheduled,
			...(taskWakeup ? { taskWakeup: true } : {}),
			...(workspaceCompletionAdmin === undefined ? {} : { workspaceCompletionAdmin }),
		});
	}

	/** Sender bound to the oldest active turn; `undefined` means no turn is currently bound. */
	boundTurnSender(durableConversationId: string): string | null | undefined {
		const entries = this.turnSenders.get(durableConversationId);
		if (entries === undefined) return undefined;
		for (const { sender } of entries.values()) return sender;
		return undefined;
	}

	/** True when the active turn head for this conversation is a system task wakeup turn. */
	isTaskWakeupTurn(durableConversationId: string): boolean {
		return this.turnSenders.get(durableConversationId)?.values().next().value?.taskWakeup === true;
	}

	async boundScheduledTurn(conversationId: string): Promise<ScheduledTurn | undefined> {
		const entries = this.turnSenders.get(conversationId);
		const head = entries?.entries().next().value;
		if (head === undefined || !head[1].scheduled) return undefined;
		const sessionId = this.deps.sessionIdForDurableConversation(conversationId);
		if (sessionId === undefined) return undefined;
		const turn = await this.deps.schedules().scheduledTurn(sessionId, head[0]);
		return entries?.get(head[0]) === head[1] ? turn : undefined;
	}

	async renderInjectedPromptHooks(sessionId: string): Promise<string | undefined> {
		const promptHooks = this.deps.promptHooks();
		try {
			const policy = await this.deps.conversationPolicy().effectivePolicy(sessionId);
			if (policy.sharedMemoryEnabled === false) {
				return await promptHooks.renderContextExcludingShared(sessionId);
			}
		} catch (error) {
			this.deps.runtimeLog.warn(
				"prompt hook shared-memory check failed; withholding shared hooks",
				{
					error: error instanceof Error ? error.message : String(error),
					sessionId,
				},
			);
			return await promptHooks.renderContextExcludingShared(sessionId);
		}
		return await promptHooks.renderContext(sessionId);
	}

	async scheduleAdminPrincipal(
		conversationId: string,
		turn?: ScheduledTurn,
	): Promise<SchedulePrincipal | undefined> {
		const head = this.turnSenders.get(conversationId)?.entries().next().value;
		if (head === undefined) return undefined;
		const [requestId, bound] = head;
		const scheduled =
			turn ?? (bound.scheduled ? await this.boundScheduledTurn(conversationId) : undefined);
		if (scheduled !== undefined) {
			if (
				!bound.scheduled ||
				requestId !== `${SCHEDULE_OCCURRENCE_REQUEST_PREFIX}${scheduled.occurrenceId}`
			) {
				return undefined;
			}
			// A scheduled turn runs under the creator snapshot persisted with the schedule.
			return scheduled.principal;
		}
		const sender = bound.sender;
		if (sender === undefined || sender === null) return undefined;
		const caller = await resolveImCallerContext({
			conversationId,
			database: this.deps.domainDatabase(),
			overrides: { turnBoundSender: sender },
			settings: this.deps.pluginSettings(),
		});
		if (this.turnSenders.get(conversationId)?.values().next().value !== bound) {
			return undefined;
		}
		if ((caller.chatKind === "private" || caller.chatKind === "group") && caller.isAdmin === true) {
			return { admin: true, id: sender, kind: "im" };
		}
		if (
			caller.chatKind === "webui" &&
			caller.isAdmin === true &&
			caller.senderPlatformId !== undefined
		) {
			return { admin: true, id: "webui-admin", kind: "webui" };
		}
		return undefined;
	}

	async boundScheduledAdminPrincipal(
		conversationId: string,
	): Promise<SchedulePrincipal | undefined> {
		const turn = await this.boundScheduledTurn(conversationId);
		return turn === undefined ? undefined : await this.scheduleAdminPrincipal(conversationId, turn);
	}

	workspaceCompletionAdminPrincipal(conversationId: string): SchedulePrincipal | undefined {
		const head = this.turnSenders.get(conversationId)?.entries().next().value;
		if (head === undefined) return undefined;
		const [requestId, bound] = head;
		if (
			bound.workspaceCompletionAdmin !== true ||
			bound.sender === null ||
			!requestId.startsWith(WORKSPACE_COMPLETION_REQUEST_PREFIX)
		) {
			return undefined;
		}
		return { admin: true, id: bound.sender, kind: "im" };
	}

	async resolveToolCallerContext(
		durableConversationId: string,
	): Promise<Awaited<ReturnType<typeof resolveImCallerContext>>> {
		const headBinding = this.turnSenders.get(durableConversationId)?.values().next().value;
		if (headBinding?.taskWakeup === true) {
			return await resolveImCallerContext({
				conversationId: durableConversationId,
				database: this.deps.domainDatabase(),
				overrides: { isAdmin: false, turnBoundSender: null },
				settings: this.deps.pluginSettings(),
			});
		}
		const goalPrincipal = this.goalPrincipals.get(durableConversationId);
		if (goalPrincipal !== undefined) {
			return await resolveImCallerContext({
				conversationId: durableConversationId,
				database: this.deps.domainDatabase(),
				overrides: {
					isAdmin: goalPrincipal.isAdmin,
					...(goalPrincipal.isAdmin ? { role: "admin" } : {}),
					turnBoundSender: goalPrincipal.senderId,
				},
				settings: this.deps.pluginSettings(),
			});
		}
		const adminPrincipal =
			this.workspaceCompletionAdminPrincipal(durableConversationId) ??
			(await this.scheduleAdminPrincipal(durableConversationId));
		return await resolveImCallerContext({
			conversationId: durableConversationId,
			database: this.deps.domainDatabase(),
			overrides:
				adminPrincipal === undefined
					? { turnBoundSender: this.boundTurnSender(durableConversationId) }
					: { isAdmin: true, turnBoundSender: adminPrincipal.id },
			settings: this.deps.pluginSettings(),
		});
	}

	/**
	 * Builds a fail-closed root AuthChain for the given durable conversation and surface,
	 * reflecting active turn-bound sender, mixed-steer tainting, Goal owner snapshot, and
	 * ConversationPolicy flags.
	 */
	async buildAuthChain(
		durableConversationId: string,
		surface: AgentSurface,
		options: {
			readonly profileId?: string | undefined;
			readonly hooks?: readonly AuthPreToolHook[] | undefined;
			readonly deniedTools?: readonly string[] | undefined;
		} = {},
	): Promise<AuthChain> {
		const caller = await this.resolveToolCallerContext(durableConversationId);
		const entries = this.turnSenders.get(durableConversationId);
		const head = entries?.values().next().value;
		const hasGoalPrincipal = this.goalPrincipals.has(durableConversationId);
		const isTaskWakeup = head?.taskWakeup === true;
		const tainted =
			!hasGoalPrincipal &&
			head !== undefined &&
			(head.mixedSteerTainted === true ||
				(head.sender === null &&
					!isTaskWakeup &&
					caller.chatKind !== "webui" &&
					head.scheduled !== true &&
					head.workspaceCompletionAdmin !== true));

		let sandboxWorkspaceEnabled: boolean | undefined;
		let workspaceDelegationEnabled: boolean | undefined;
		const sessionId =
			caller.domainConversationId ??
			this.deps.sessionIdForDurableConversation(durableConversationId);
		if (sessionId !== undefined) {
			try {
				const policy = await this.deps.conversationPolicy().effectivePolicy(sessionId);
				sandboxWorkspaceEnabled = policy.sandboxWorkspaceEnabled;
				workspaceDelegationEnabled = policy.workspaceDelegationEnabled;
			} catch {
				// Fail closed on policy read errors
				sandboxWorkspaceEnabled = false;
				workspaceDelegationEnabled = false;
			}
		}

		return buildRootAuthChainFromCaller({
			rootConversationId: durableConversationId,
			surface,
			caller,
			...(isTaskWakeup ? { principalKind: "system" as const } : {}),
			...(options.profileId !== undefined ? { profileId: options.profileId } : {}),
			...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
			...(options.deniedTools !== undefined ? { deniedTools: options.deniedTools } : {}),
			tainted,
			...(tainted ? { taintReason: "mixed_steer" } : {}),
			policyFlags: {
				sandboxWorkspaceEnabled,
				workspaceDelegationEnabled,
			},
		});
	}

	settleTurnSender(
		durableConversationId: string,
		submissionRequestId: string,
		preserveReplyState = false,
	): void {
		this.workspaceCompletionPrincipals.delete(submissionRequestId);
		const entries = this.turnSenders.get(durableConversationId);
		if (entries === undefined) return;
		entries.delete(submissionRequestId);
		if (entries.size > 0) return;
		this.turnSenders.delete(durableConversationId);
		if (!preserveReplyState) this.deps.replyDispatcher().beginTurn(durableConversationId);
	}

	async readConversationKind(durableConversationId: string): Promise<string | undefined> {
		const known = this.sessionKindByDurableId.get(durableConversationId);
		if (known !== undefined) return known;
		const database = this.deps.domainDatabase();
		if (database === undefined) return undefined;
		const [row] = await database
			.select({ chatKind: chatObjects.kind, sessionKind: conversations.kind })
			.from(conversations)
			.leftJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
			.where(eq(conversations.durableConversationId, durableConversationId))
			.limit(1);
		const kind = row?.chatKind ?? row?.sessionKind;
		if (kind !== undefined) this.sessionKindByDurableId.set(durableConversationId, kind);
		return kind;
	}

	async applySessionToolPolicy(
		durableConversationId: string,
		policy: {
			readonly capabilities: readonly string[];
			readonly extraRemovedTools?: readonly string[] | undefined;
			readonly sandboxWorkspaceEnabled?: boolean;
			readonly workspaceDelegationEnabled?: boolean;
		},
	): Promise<void> {
		const database = this.deps.domainDatabase();
		const host = this.deps.conversationHost();
		if (database === undefined || host === undefined) return;
		const proactiveTools = this.deps.pluginHost().modelToolNames("proactive-scheduler");
		let kind: string | undefined;
		let readFailed = false;
		const queryKind = async (): Promise<string | undefined> => {
			const [row] = await database
				.select({ chatKind: chatObjects.kind, sessionKind: conversations.kind })
				.from(conversations)
				.leftJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
				.where(eq(conversations.durableConversationId, durableConversationId))
				.limit(1);
			return row?.chatKind ?? row?.sessionKind;
		};
		try {
			kind = await queryKind();
		} catch {
			try {
				kind = await queryKind();
			} catch (retryError) {
				readFailed = true;
				kind = this.sessionKindByDurableId.get(durableConversationId);
				this.deps.runtimeLog.warn(
					kind === undefined
						? "conversation tool policy read failed; applying fail-closed chat tool filter"
						: "conversation tool policy read failed; reusing cached conversation kind",
					{
						cachedKind: kind ?? null,
						durableConversationId,
						error: retryError instanceof Error ? retryError.message : String(retryError),
					},
				);
			}
		}
		if (kind !== undefined && !readFailed) {
			this.sessionKindByDurableId.set(durableConversationId, kind);
		}
		let agentAccess = false;
		try {
			agentAccess = this.deps.prompts().agentAccess();
		} catch {
			agentAccess = false;
		}
		const removed = new Set(
			computeOmittedSessionTools({
				agentAccess,
				capabilities: policy.capabilities,
				chatSurfaceOmitted: host.modelToolNamesNotForSurface("chat"),
				codingSurfaceOmitted: host.modelToolNamesNotForSurface("coding"),
				goalSurfaceOmitted: host.modelToolNamesNotForSurface("goal"),
				kind,
				proactiveTools,
				readFailed,
				sandboxWorkspaceEnabled: policy.sandboxWorkspaceEnabled === true,
				workspaceDelegationEnabled: policy.workspaceDelegationEnabled === true,
			}),
		);
		for (const toolName of policy.extraRemovedTools ?? []) removed.add(toolName);
		try {
			await host.updateToolAccess(durableConversationId, { remove: [...removed] });
		} catch (error) {
			this.deps.runtimeLog.warn("conversation tool policy sync failed", {
				durableConversationId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
