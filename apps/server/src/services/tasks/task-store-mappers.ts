import type {
	AgentTaskDriver,
	AgentTaskEvent,
	AgentTaskInputRequest,
	AgentTaskProgress,
	AgentTaskRecord,
	AgentTaskSideEffect,
	AgentTaskSummary,
	AgentTaskSurface,
	AgentTaskWakeupPolicy,
} from "@tsukaima/contracts";
import type { agentTaskEvents, agentTasks } from "@tsukaima/db";

export type AgentTaskRow = typeof agentTasks.$inferSelect;
export type AgentTaskEventRow = typeof agentTaskEvents.$inferSelect;

export interface CreateAgentTaskInput {
	readonly id: string;
	readonly traceId: string;
	readonly rootConversationId: string;
	readonly ownerSessionId: string;
	readonly ownerDurableConversationId: string;
	readonly ownerSurface: AgentTaskSurface;
	readonly ownerAgentId?: string | null | undefined;
	readonly originRunId?: string | null | undefined;
	readonly originToolCallId?: string | null | undefined;
	readonly originMessageSeq: number;
	readonly parentTaskId?: string | null | undefined;
	readonly driver: AgentTaskDriver;
	readonly toolName: string;
	readonly canonicalName: string;
	readonly serverId?: string | null | undefined;
	readonly externalTaskId?: string | null | undefined;
	readonly idempotencyKey: string;
	readonly sideEffect: AgentTaskSideEffect;
	readonly argsSummary: Record<string, unknown>;
	readonly replayPayloadJson?: string | null | undefined;
	readonly blockingMode: "auto_detach" | "always_async";
	readonly wakeupPolicy: AgentTaskWakeupPolicy;
	readonly cancelOnParentInterrupt: boolean;
	readonly inlineGraceMs: number;
	readonly maxDurationMs: number;
	readonly deadlineAtMs: number;
	readonly authChainSnapshotJson: string;
	readonly ownerPrincipalId: string | null;
	readonly nowMs: number;
}

export interface ResolvedCanonicalOwnerSession {
	readonly ownerSessionId: string;
	readonly ownerDurableConversationId: string;
	readonly rootConversationId: string;
	readonly originMessageSeq: number;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
	if (raw === null || raw.length === 0) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function parseStringArray(raw: string | null): string[] {
	if (raw === null || raw.length === 0) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((item): item is string => typeof item === "string")
			: [];
	} catch {
		return [];
	}
}

function parseInputRequest(raw: string | null): AgentTaskInputRequest | null {
	const obj = parseJsonObject(raw);
	if (obj === null || typeof obj.prompt !== "string" || obj.prompt.length === 0) return null;
	const kind =
		obj.kind === "approval" || obj.kind === "elicitation" || obj.kind === "input"
			? obj.kind
			: "input";
	const schema =
		typeof obj.schema === "object" && obj.schema !== null && !Array.isArray(obj.schema)
			? (obj.schema as Record<string, unknown>)
			: undefined;
	return {
		kind,
		prompt: obj.prompt,
		...(schema === undefined ? {} : { schema }),
	};
}

function progressFromRow(row: AgentTaskRow): AgentTaskProgress | null {
	if (
		row.progressCurrent === null &&
		row.progressTotal === null &&
		(row.progressMessage === null || row.progressMessage.length === 0)
	) {
		return null;
	}
	return {
		current: row.progressCurrent,
		message: row.progressMessage,
		total: row.progressTotal,
	};
}

export function toTaskSummary(row: AgentTaskRow): AgentTaskSummary {
	return {
		blockingMode: row.blockingMode,
		canRetry:
			row.replayPayloadJson !== null &&
			(row.status === "failed" ||
				row.status === "timed_out" ||
				row.status === "cancelled" ||
				row.status === "uncertain"),
		completedAtMs: row.completedAtMs,
		createdAtMs: row.createdAtMs,
		deadlineAtMs: row.deadlineAtMs,
		detached: row.detached === 1,
		driver: row.driver,
		errorCode: row.errorCode,
		errorMessage: row.errorMessage,
		hasArtifactOutput: row.resultArtifactPath !== null && row.resultArtifactPath.length > 0,
		heartbeatAtMs: row.heartbeatAtMs,
		id: row.id,
		inputRequest: parseInputRequest(row.inputRequestJson),
		ownerSessionId: row.ownerSessionId,
		ownerSurface: row.ownerSurface,
		progress: progressFromRow(row),
		retryable: row.retryable === 1,
		rootConversationId: row.rootConversationId,
		serverId: row.serverId,
		sideEffect: row.sideEffect,
		startedAtMs: row.startedAtMs,
		status: row.status,
		toolName: row.toolName,
		updatedAtMs: row.updatedAtMs,
		wakeupPolicy: row.wakeupPolicy,
	};
}

export function toTaskRecord(row: AgentTaskRow): AgentTaskRecord {
	return {
		...toTaskSummary(row),
		argsSummary: parseJsonObject(row.argsSummaryJson) ?? {},
		cancelOnParentInterrupt: row.cancelOnParentInterrupt === 1,
		canonicalName: row.canonicalName,
		detachedAtMs: row.detachedAtMs,
		externalTaskId: row.externalTaskId,
		idempotencyKey: row.idempotencyKey,
		inlineGraceMs: row.inlineGraceMs,
		maxDurationMs: row.maxDurationMs,
		notifiedAtMs: row.notifiedAtMs,
		originMessageSeq: row.originMessageSeq,
		originRunId: row.originRunId,
		originToolCallId: row.originToolCallId,
		outputMediaIds: parseStringArray(row.outputMediaIdsJson),
		ownerAgentId: row.ownerAgentId,
		ownerDurableConversationId: row.ownerDurableConversationId,
		ownerPrincipalId: row.ownerPrincipalId,
		parentTaskId: row.parentTaskId,
		resultSummary: parseJsonObject(row.resultSummaryJson),
		traceId: row.traceId,
	};
}

export function toTaskEvent(row: AgentTaskEventRow): AgentTaskEvent {
	return {
		createdAtMs: row.createdAtMs,
		id: row.id,
		kind: row.kind,
		payload: parseJsonObject(row.payloadJson) ?? {},
		seq: row.seq,
		taskId: row.taskId,
	};
}
