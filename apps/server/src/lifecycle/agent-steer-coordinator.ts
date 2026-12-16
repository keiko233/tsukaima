import { randomUUID } from "node:crypto";
import type { AgentLinkRecord, AgentSteerKind, AgentSteerRecord } from "@tsukaima/contracts";
import {
	currentAgentId,
	isMixedSteerPrincipal,
	parseAuthChainSnapshot,
	type AuthChain,
} from "@tsukaima/core";
import type { AgentLineageStore } from "../services/agent-lineage-store.ts";

export class AgentSteerError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "AgentSteerError";
		this.code = code;
	}
}

export interface ParentChatNotificationPayload {
	readonly parentSessionId: string;
	readonly fromAgentId: string;
	readonly traceId: string;
	readonly steerId: string;
	readonly kind: Extract<AgentSteerKind, "question" | "blocker" | "progress">;
	readonly message: string;
	readonly awaitReply: boolean;
	/** Always false: upstream notifications from children NEVER escalate parent chat privileges. */
	readonly forceAdmin: false;
}

export interface ChildDeliveryPayload {
	readonly link: AgentLinkRecord;
	readonly steer: AgentSteerRecord;
	readonly message: string;
	readonly needsResume: boolean;
}

export interface AgentSteerCoordinatorDeps {
	readonly lineageStore: AgentLineageStore;
	readonly deliverToChild: (payload: ChildDeliveryPayload) => Promise<void>;
	readonly notifyParentChat: (payload: ParentChatNotificationPayload) => Promise<void>;
	readonly abortChild: (link: AgentLinkRecord, reason: string) => Promise<void>;
	readonly now?: (() => number) | undefined;
}

/**
 * Durable bidirectional steering coordinator connecting Chat <-> Workspace and Chat <-> Goal
 * via persisted `agent_links` and `agent_steers`.
 *
 * Security invariants:
 * - Cross-user or tainted steers targeting an admin child fail closed (`principal_mismatch_denied`).
 * - Upstream `parent_steer` notifications always run as non-privileged (`forceAdmin: false`).
 * - `awaitReply: true` hibernates the child (`waiting_for_parent` / `paused_awaiting_user`) and
 *   resumes cleanly when the parent delivers an `answer` steer (including after server restarts).
 */
export class AgentSteerCoordinator {
	private readonly deps: AgentSteerCoordinatorDeps;
	private readonly now: () => number;

	constructor(deps: AgentSteerCoordinatorDeps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
	}

	private assertCallerCanControlLink(callerChain: AuthChain, link: AgentLinkRecord): void {
		const snapshot = parseAuthChainSnapshot(link.authChainSnapshotJson);
		if (snapshot === undefined) {
			throw new AgentSteerError(
				"invalid_auth_snapshot",
				`Target agent "${link.agentId}" has a corrupt AuthChain snapshot; failing closed`,
			);
		}
		const targetPrincipal = {
			kind: snapshot.principal.kind,
			id: snapshot.principal.id,
			isAdmin: snapshot.tainted ? false : snapshot.principal.isAdmin,
			...(snapshot.principal.channelId !== undefined
				? { channelId: snapshot.principal.channelId }
				: {}),
			...(snapshot.principal.chatKind !== undefined
				? { chatKind: snapshot.principal.chatKind }
				: {}),
		};
		const mixed = isMixedSteerPrincipal(targetPrincipal, callerChain.principal);
		if (targetPrincipal.isAdmin && (callerChain.tainted || mixed)) {
			throw new AgentSteerError(
				"principal_mismatch_denied",
				`Cannot control admin agent "${link.agentId}" from a different or tainted principal`,
			);
		}
		if (!callerChain.principal.isAdmin && mixed) {
			throw new AgentSteerError(
				"principal_mismatch_denied",
				`Cannot control another user's agent "${link.agentId}"`,
			);
		}
	}

	/**
	 * Downstream steer: Chat -> Workspace/Goal (`followup` or `answer`).
	 */
	async steerChild(input: {
		readonly callerChain: AuthChain;
		readonly callerSessionId: string;
		readonly targetAgentId: string;
		readonly kind: Extract<AgentSteerKind, "followup" | "answer">;
		readonly message: string;
		readonly replyToSteerId?: string | undefined;
	}): Promise<{ readonly steer: AgentSteerRecord; readonly resumed: boolean }> {
		const link = await this.deps.lineageStore.getLinkByAgentId(input.targetAgentId);
		if (link === undefined) {
			throw new AgentSteerError("agent_not_found", `Unknown agentId "${input.targetAgentId}"`);
		}
		if (link.parentSessionId !== input.callerSessionId) {
			throw new AgentSteerError(
				"lineage_mismatch",
				`Agent "${input.targetAgentId}" does not belong to session "${input.callerSessionId}"`,
			);
		}
		if (link.status === "completed" || link.status === "failed" || link.status === "cancelled") {
			throw new AgentSteerError(
				"agent_terminal",
				`Agent "${input.targetAgentId}" is already ${link.status}`,
			);
		}

		this.assertCallerCanControlLink(input.callerChain, link);

		const nowMs = this.now();
		const fromAgentId = currentAgentId(input.callerChain) ?? `agent_chat_${input.callerSessionId}`;
		const resolvedReplyTo = input.replyToSteerId ?? link.pendingQuestionSteerId ?? null;

		const steer = await this.deps.lineageStore.enqueueSteer({
			id: `steer_${randomUUID().slice(0, 12)}`,
			traceId: link.traceId,
			chainId: link.chainId,
			fromAgentId,
			toAgentId: link.agentId,
			direction: "down",
			kind: input.kind,
			senderPrincipalId: input.callerChain.principal.id,
			senderIsAdmin: input.callerChain.principal.isAdmin && !input.callerChain.tainted,
			payloadJson: JSON.stringify({ message: input.message }),
			awaitReply: false,
			replyToSteerId: resolvedReplyTo,
			nowMs,
		});

		const needsResume =
			link.status === "waiting_for_parent" || link.status === "paused_awaiting_user";

		if (resolvedReplyTo !== null) {
			await this.deps.lineageStore.updateSteerState(resolvedReplyTo, "answered", nowMs);
		}
		if (needsResume || link.pendingQuestionSteerId !== null) {
			await this.deps.lineageStore.updateLinkStatus({
				agentId: link.agentId,
				status: "active",
				pendingQuestionSteerId: null,
				nowMs,
			});
		}

		await this.deps.deliverToChild({
			link,
			steer,
			message: input.message,
			needsResume,
		});
		await this.deps.lineageStore.updateSteerState(steer.id, "delivered", this.now());

		const delivered = (await this.deps.lineageStore.getSteerById(steer.id)) ?? steer;
		return { steer: delivered, resumed: needsResume };
	}

	/**
	 * Upstream steer: Workspace/Goal -> Parent Chat (`question`, `blocker`, or `progress`).
	 */
	async steerParent(input: {
		readonly childAgentId: string;
		readonly kind: Extract<AgentSteerKind, "question" | "blocker" | "progress">;
		readonly message: string;
		readonly awaitReply?: boolean | undefined;
	}): Promise<{ readonly steer: AgentSteerRecord; readonly hibernated: boolean }> {
		const link = await this.deps.lineageStore.getLinkByAgentId(input.childAgentId);
		if (link === undefined) {
			throw new AgentSteerError("agent_not_found", `Unknown child agentId "${input.childAgentId}"`);
		}
		if (link.parentSessionId === null) {
			throw new AgentSteerError(
				"no_parent_session",
				`Agent "${input.childAgentId}" has no linked parent session`,
			);
		}

		const nowMs = this.now();
		const awaitReply = input.awaitReply === true;
		const toAgentId = link.parentAgentId ?? `agent_chat_${link.parentSessionId}`;

		const steer = await this.deps.lineageStore.enqueueSteer({
			id: `steer_${randomUUID().slice(0, 12)}`,
			traceId: link.traceId,
			chainId: link.chainId,
			fromAgentId: link.agentId,
			toAgentId,
			direction: "up",
			kind: input.kind,
			senderPrincipalId: null,
			senderIsAdmin: false,
			payloadJson: JSON.stringify({ message: input.message }),
			awaitReply,
			nowMs,
		});

		if (awaitReply) {
			const nextStatus = link.surface === "goal" ? "paused_awaiting_user" : "waiting_for_parent";
			await this.deps.lineageStore.updateLinkStatus({
				agentId: link.agentId,
				status: nextStatus,
				pendingQuestionSteerId: steer.id,
				nowMs,
			});
		}

		await this.deps.notifyParentChat({
			parentSessionId: link.parentSessionId,
			fromAgentId: link.agentId,
			traceId: link.traceId,
			steerId: steer.id,
			kind: input.kind,
			message: input.message,
			awaitReply,
			forceAdmin: false,
		});

		await this.deps.lineageStore.updateSteerState(steer.id, "delivered", this.now());
		const delivered = (await this.deps.lineageStore.getSteerById(steer.id)) ?? steer;
		return { steer: delivered, hibernated: awaitReply };
	}

	async getAgentStatus(input: {
		readonly callerSessionId: string;
		readonly targetAgentId?: string | undefined;
	}): Promise<readonly AgentLinkRecord[]> {
		if (input.targetAgentId !== undefined) {
			const link = await this.deps.lineageStore.getLinkByAgentId(input.targetAgentId);
			if (link === undefined || link.parentSessionId !== input.callerSessionId) {
				return [];
			}
			return [link];
		}
		return await this.deps.lineageStore.listActiveChildren(input.callerSessionId);
	}

	async stopAgent(input: {
		readonly callerChain: AuthChain;
		readonly callerSessionId: string;
		readonly targetAgentId: string;
		readonly reason?: string | undefined;
	}): Promise<AgentLinkRecord> {
		const link = await this.deps.lineageStore.getLinkByAgentId(input.targetAgentId);
		if (link === undefined) {
			throw new AgentSteerError("agent_not_found", `Unknown agentId "${input.targetAgentId}"`);
		}
		if (link.parentSessionId !== input.callerSessionId) {
			throw new AgentSteerError(
				"lineage_mismatch",
				`Agent "${input.targetAgentId}" does not belong to session "${input.callerSessionId}"`,
			);
		}
		this.assertCallerCanControlLink(input.callerChain, link);

		const nowMs = this.now();
		await this.deps.abortChild(link, input.reason ?? "stopped_by_parent");
		await this.deps.lineageStore.updateLinkStatus({
			agentId: link.agentId,
			status: "cancelled",
			pendingQuestionSteerId: null,
			closedAtMs: nowMs,
			nowMs,
		});
		const pending = await this.deps.lineageStore.listPendingSteers(link.agentId);
		for (const steer of pending) {
			await this.deps.lineageStore.updateSteerState(steer.id, "dropped", nowMs);
		}
		return (await this.deps.lineageStore.getLinkByAgentId(link.agentId)) ?? link;
	}

	/**
	 * Renders a compact `[Active Linked Agents]` context block for the Chat surface prompt so
	 * the Chat agent can correlate follow-up user instructions or question replies to exact
	 * `agentId` and `pendingQuestionSteerId` values.
	 */
	async renderActiveLinkedAgentsContext(parentSessionId: string): Promise<string | undefined> {
		const children = await this.deps.lineageStore.listActiveChildren(parentSessionId);
		if (children.length === 0) return undefined;
		const lines = [
			"[Active Linked Agents]",
			...children.map((child) => {
				const kindPart = child.workspaceKind !== null ? `/${child.workspaceKind}` : "";
				const pendingPart =
					child.pendingQuestionSteerId !== null
						? ` · awaitingReplyTo=${child.pendingQuestionSteerId}`
						: "";
				return `- agentId=${child.agentId} · traceId=${child.traceId} · ${child.surface}${kindPart} · status=${child.status}${pendingPart}`;
			}),
			"Use agent_steer({ agentId, kind, message, replyToSteerId? }) to send follow-up instructions or answer a waiting child agent, agent_status() to inspect progress, or agent_stop({ agentId }) to cancel.",
		];
		return lines.join("\n");
	}
}
