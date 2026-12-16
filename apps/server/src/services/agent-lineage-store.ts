import type {
	AgentLinkRecord,
	AgentLinkStatus,
	AgentLinkSurface,
	AgentSteerDeliveryState,
	AgentSteerDirection,
	AgentSteerKind,
	AgentSteerRecord,
} from "@tsukaima/contracts";
import { agentLinks, agentSteers, type TsukaimaDatabase } from "@tsukaima/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

export interface CreateAgentLinkInput {
	readonly agentId: string;
	readonly traceId: string;
	readonly chainId: string;
	readonly parentAgentId?: string | null | undefined;
	readonly parentSessionId?: string | null | undefined;
	readonly childSessionId: string;
	readonly surface: AgentLinkSurface;
	readonly workspaceKind?: string | null | undefined;
	readonly runId?: string | null | undefined;
	readonly status?: AgentLinkStatus | undefined;
	readonly authChainSnapshotJson: string;
	readonly nowMs?: number | undefined;
}

export interface UpdateAgentLinkStatusInput {
	readonly agentId: string;
	readonly status: AgentLinkStatus;
	readonly runId?: string | null | undefined;
	readonly pendingQuestionSteerId?: string | null | undefined;
	readonly closedAtMs?: number | null | undefined;
	readonly nowMs?: number | undefined;
}

export interface EnqueueAgentSteerInput {
	readonly id: string;
	readonly traceId: string;
	readonly chainId: string;
	readonly fromAgentId: string;
	readonly toAgentId: string;
	readonly direction: AgentSteerDirection;
	readonly kind: AgentSteerKind;
	readonly senderPrincipalId?: string | null | undefined;
	readonly senderIsAdmin: boolean;
	readonly payloadJson: string;
	readonly awaitReply?: boolean | undefined;
	readonly replyToSteerId?: string | null | undefined;
	readonly nowMs?: number | undefined;
}

function mapLinkRow(row: typeof agentLinks.$inferSelect): AgentLinkRecord {
	return {
		agentId: row.agentId,
		traceId: row.traceId,
		chainId: row.chainId,
		parentAgentId: row.parentAgentId,
		parentSessionId: row.parentSessionId,
		childSessionId: row.childSessionId,
		surface: row.surface,
		workspaceKind: row.workspaceKind,
		runId: row.runId,
		status: row.status,
		authChainSnapshotJson: row.authChainSnapshotJson,
		pendingQuestionSteerId: row.pendingQuestionSteerId,
		createdAtMs: row.createdAtMs,
		updatedAtMs: row.updatedAtMs,
		closedAtMs: row.closedAtMs,
	};
}

function mapSteerRow(row: typeof agentSteers.$inferSelect): AgentSteerRecord {
	return {
		id: row.id,
		traceId: row.traceId,
		chainId: row.chainId,
		fromAgentId: row.fromAgentId,
		toAgentId: row.toAgentId,
		direction: row.direction,
		kind: row.kind,
		senderPrincipalId: row.senderPrincipalId,
		senderIsAdmin: row.senderIsAdmin === 1,
		payloadJson: row.payloadJson,
		awaitReply: row.awaitReply === 1,
		replyToSteerId: row.replyToSteerId,
		deliveryState: row.deliveryState,
		createdAtMs: row.createdAtMs,
		deliveredAtMs: row.deliveredAtMs,
		answeredAtMs: row.answeredAtMs,
	};
}

const ACTIVE_LINK_STATUSES: readonly AgentLinkStatus[] = [
	"active",
	"paused_awaiting_user",
	"waiting_for_parent",
];

/**
 * Persistent repository for `agent_links` and `agent_steers`.
 * Provides crash-safe lineage lookup and bidirectional steer queue state transitions.
 */
export class AgentLineageStore {
	private readonly db: TsukaimaDatabase;

	constructor(db: TsukaimaDatabase) {
		this.db = db;
	}

	async createLink(input: CreateAgentLinkInput): Promise<AgentLinkRecord> {
		const nowMs = input.nowMs ?? Date.now();
		const values: typeof agentLinks.$inferInsert = {
			agentId: input.agentId,
			traceId: input.traceId,
			chainId: input.chainId,
			parentAgentId: input.parentAgentId ?? null,
			parentSessionId: input.parentSessionId ?? null,
			childSessionId: input.childSessionId,
			surface: input.surface,
			workspaceKind: input.workspaceKind ?? null,
			runId: input.runId ?? null,
			status: input.status ?? "active",
			authChainSnapshotJson: input.authChainSnapshotJson,
			pendingQuestionSteerId: null,
			createdAtMs: nowMs,
			updatedAtMs: nowMs,
			closedAtMs: null,
		};
		await this.db.insert(agentLinks).values(values);
		return {
			agentId: values.agentId,
			traceId: values.traceId,
			chainId: values.chainId,
			parentAgentId: values.parentAgentId ?? null,
			parentSessionId: values.parentSessionId ?? null,
			childSessionId: values.childSessionId,
			surface: values.surface,
			workspaceKind: values.workspaceKind ?? null,
			runId: values.runId ?? null,
			status: values.status ?? "active",
			authChainSnapshotJson: values.authChainSnapshotJson,
			pendingQuestionSteerId: null,
			createdAtMs: nowMs,
			updatedAtMs: nowMs,
			closedAtMs: null,
		};
	}

	async getLinkByAgentId(agentId: string): Promise<AgentLinkRecord | undefined> {
		const [row] = await this.db
			.select()
			.from(agentLinks)
			.where(eq(agentLinks.agentId, agentId))
			.limit(1);
		return row === undefined ? undefined : mapLinkRow(row);
	}

	async getLinkByChildSessionId(childSessionId: string): Promise<AgentLinkRecord | undefined> {
		const [row] = await this.db
			.select()
			.from(agentLinks)
			.where(eq(agentLinks.childSessionId, childSessionId))
			.orderBy(desc(agentLinks.updatedAtMs))
			.limit(1);
		return row === undefined ? undefined : mapLinkRow(row);
	}

	async listActiveChildren(parentSessionId: string): Promise<readonly AgentLinkRecord[]> {
		const rows = await this.db
			.select()
			.from(agentLinks)
			.where(
				and(
					eq(agentLinks.parentSessionId, parentSessionId),
					inArray(agentLinks.status, [...ACTIVE_LINK_STATUSES]),
				),
			)
			.orderBy(desc(agentLinks.updatedAtMs));
		return rows.map(mapLinkRow);
	}

	async listLinksByTrace(traceId: string): Promise<readonly AgentLinkRecord[]> {
		const rows = await this.db
			.select()
			.from(agentLinks)
			.where(eq(agentLinks.traceId, traceId))
			.orderBy(asc(agentLinks.createdAtMs));
		return rows.map(mapLinkRow);
	}

	async updateLinkStatus(input: UpdateAgentLinkStatusInput): Promise<void> {
		const nowMs = input.nowMs ?? Date.now();
		const isTerminal =
			input.status === "completed" || input.status === "failed" || input.status === "cancelled";
		const patch: Partial<typeof agentLinks.$inferInsert> = {
			status: input.status,
			updatedAtMs: nowMs,
			...(input.runId !== undefined ? { runId: input.runId } : {}),
			...(input.pendingQuestionSteerId !== undefined
				? { pendingQuestionSteerId: input.pendingQuestionSteerId }
				: {}),
			...(input.closedAtMs !== undefined
				? { closedAtMs: input.closedAtMs }
				: isTerminal
					? { closedAtMs: nowMs }
					: {}),
		};
		await this.db.update(agentLinks).set(patch).where(eq(agentLinks.agentId, input.agentId));
	}

	async enqueueSteer(input: EnqueueAgentSteerInput): Promise<AgentSteerRecord> {
		const nowMs = input.nowMs ?? Date.now();
		const values: typeof agentSteers.$inferInsert = {
			id: input.id,
			traceId: input.traceId,
			chainId: input.chainId,
			fromAgentId: input.fromAgentId,
			toAgentId: input.toAgentId,
			direction: input.direction,
			kind: input.kind,
			senderPrincipalId: input.senderPrincipalId ?? null,
			senderIsAdmin: input.senderIsAdmin ? 1 : 0,
			payloadJson: input.payloadJson,
			awaitReply: input.awaitReply === true ? 1 : 0,
			replyToSteerId: input.replyToSteerId ?? null,
			deliveryState: "queued",
			createdAtMs: nowMs,
			deliveredAtMs: null,
			answeredAtMs: null,
		};
		await this.db.insert(agentSteers).values(values);
		return {
			id: values.id,
			traceId: values.traceId,
			chainId: values.chainId,
			fromAgentId: values.fromAgentId,
			toAgentId: values.toAgentId,
			direction: values.direction,
			kind: values.kind,
			senderPrincipalId: values.senderPrincipalId ?? null,
			senderIsAdmin: input.senderIsAdmin,
			payloadJson: values.payloadJson,
			awaitReply: input.awaitReply === true,
			replyToSteerId: values.replyToSteerId ?? null,
			deliveryState: "queued",
			createdAtMs: nowMs,
			deliveredAtMs: null,
			answeredAtMs: null,
		};
	}

	async getSteerById(steerId: string): Promise<AgentSteerRecord | undefined> {
		const [row] = await this.db
			.select()
			.from(agentSteers)
			.where(eq(agentSteers.id, steerId))
			.limit(1);
		return row === undefined ? undefined : mapSteerRow(row);
	}

	async listPendingSteers(toAgentId: string): Promise<readonly AgentSteerRecord[]> {
		const rows = await this.db
			.select()
			.from(agentSteers)
			.where(and(eq(agentSteers.toAgentId, toAgentId), eq(agentSteers.deliveryState, "queued")))
			.orderBy(asc(agentSteers.createdAtMs));
		return rows.map(mapSteerRow);
	}

	async updateSteerState(
		steerId: string,
		deliveryState: AgentSteerDeliveryState,
		nowMs = Date.now(),
	): Promise<void> {
		const patch: Partial<typeof agentSteers.$inferInsert> = {
			deliveryState,
			...(deliveryState === "delivered" ? { deliveredAtMs: nowMs } : {}),
			...(deliveryState === "answered" ? { answeredAtMs: nowMs } : {}),
		};
		await this.db.update(agentSteers).set(patch).where(eq(agentSteers.id, steerId));
	}

	async listSteersByTrace(traceId: string): Promise<readonly AgentSteerRecord[]> {
		const rows = await this.db
			.select()
			.from(agentSteers)
			.where(eq(agentSteers.traceId, traceId))
			.orderBy(asc(agentSteers.createdAtMs));
		return rows.map(mapSteerRow);
	}
}
