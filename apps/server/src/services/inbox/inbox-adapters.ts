import { and, asc, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import {
	INBOX_HANDLED_LIMIT,
	INBOX_MEMORY_LIST_CAP,
	type GoalRecord,
	type InboxContext,
	type InboxHandled,
	type InboxHandledOutcome,
	type InboxItem,
	type InboxSurface,
	type MemoryRow,
	type RealtimeSessionSummary,
	type UpgradeRecord,
} from "@tsukaima/contracts";
import {
	agentTasks,
	auditLog,
	chatObjects,
	conversations,
	memories,
	requests,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { REALTIME_APPROVAL_TTL_MS } from "../realtime/realtime-approval-store.ts";
import { toTaskRecord, type AgentTaskRow } from "../tasks/agent-task-store.ts";

export interface InboxPorts {
	readonly channels: {
		get(channelId: string): { diagnostics(): { readonly connected: boolean } } | undefined;
	};
	readonly database: () => TsukaimaDatabase | undefined;
	readonly goals: {
		listNeedsAttention(): readonly GoalRecord[] | Promise<readonly GoalRecord[]>;
	};
	readonly realtime?:
		| {
				listSessions(): readonly RealtimeSessionSummary[];
		  }
		| undefined;
	readonly tasks: {
		hasLiveInputWaiter(taskId: string): boolean;
		listWaitingInput(): Promise<readonly AgentTaskRow[]>;
	};
	readonly upgrades: {
		status(): Promise<UpgradeRecord | null>;
	};
}

export const EMPTY_INBOX_CONTEXT: InboxContext = {
	chatTitle: null,
	sessionId: null,
	sessionTitle: null,
	surface: null,
};

function requireDb(ports: InboxPorts): TsukaimaDatabase {
	const db = ports.database();
	if (db === undefined) throw new Error("Domain database is not ready");
	return db;
}

function toSurface(kind: string | null | undefined): InboxSurface | null {
	if (kind === "workspace") return "workspace";
	if (kind === "goal") return "goal";
	if (kind === "maintenance") return "maintenance";
	if (kind === "private" || kind === "group" || kind === "webui" || kind === "chat") {
		return "chat";
	}
	return null;
}

export async function resolveSessionContexts(
	db: TsukaimaDatabase,
	sessionIds: readonly string[],
): Promise<Map<string, InboxContext>> {
	const unique = [...new Set(sessionIds.filter((id) => id.length > 0))];
	const result = new Map<string, InboxContext>();
	if (unique.length === 0) return result;
	const rows = await db
		.select({
			chatTitle: chatObjects.title,
			id: conversations.id,
			kind: conversations.kind,
			title: conversations.title,
		})
		.from(conversations)
		.leftJoin(chatObjects, eq(conversations.chatObjectId, chatObjects.id))
		.where(inArray(conversations.id, unique));
	for (const row of rows) {
		result.set(row.id, {
			chatTitle: row.chatTitle ?? null,
			sessionId: row.id,
			sessionTitle: row.title ?? null,
			surface: toSurface(row.kind),
		});
	}
	return result;
}

export async function loadTaskItems(ports: InboxPorts): Promise<InboxItem[]> {
	const rows = await ports.tasks.listWaitingInput();
	const items: InboxItem[] = [];
	const db = ports.database();
	const sessionIds = rows.map((row) => row.ownerSessionId);
	const contexts =
		db === undefined
			? new Map<string, InboxContext>()
			: await resolveSessionContexts(db, sessionIds);

	for (const row of rows) {
		const record = toTaskRecord(row);
		if (record.inputRequest === null) continue;
		const resolved = contexts.get(record.ownerSessionId);
		items.push({
			argsSummary: record.argsSummary,
			blocking: true,
			context: {
				chatTitle: resolved?.chatTitle ?? null,
				sessionId: record.ownerSessionId,
				sessionTitle: resolved?.sessionTitle ?? null,
				surface: record.ownerSurface,
			},
			expiresAt: new Date(record.deadlineAtMs).toISOString(),
			id: `task:${record.id}`,
			inputRequest: record.inputRequest,
			kind: record.inputRequest.kind === "approval" ? "approval" : "request",
			originRunId: record.originRunId,
			ownerSessionId: record.ownerSessionId,
			resumable: ports.tasks.hasLiveInputWaiter(record.id),
			sideEffect: record.sideEffect,
			since: new Date(record.updatedAtMs).toISOString(),
			source: "task",
			taskId: record.id,
			toolName: record.toolName,
		});
	}
	return items;
}

export function loadVoiceItems(ports: InboxPorts): InboxItem[] {
	if (ports.realtime === undefined) return [];
	const items: InboxItem[] = [];
	for (const session of ports.realtime.listSessions()) {
		const pending = session.pendingApproval;
		if (pending === null) continue;
		const expiresMs = Date.parse(pending.expiresAt);
		const since = Number.isFinite(expiresMs)
			? new Date(Math.max(0, expiresMs - REALTIME_APPROVAL_TTL_MS)).toISOString()
			: pending.expiresAt;
		items.push({
			approvalId: pending.approvalId,
			blocking: true,
			call: pending.call,
			context: EMPTY_INBOX_CONTEXT,
			expiresAt: pending.expiresAt,
			id: `voice:${pending.approvalId}`,
			kind: "approval",
			realtimeSessionId: session.realtimeSessionId,
			since,
			source: "voice",
		});
	}
	return items;
}

export async function loadGoalItems(ports: InboxPorts): Promise<InboxItem[]> {
	const goals = await ports.goals.listNeedsAttention();
	if (goals.length === 0) return [];
	const db = ports.database();
	const contexts =
		db === undefined
			? new Map<string, InboxContext>()
			: await resolveSessionContexts(
					db,
					goals.map((goal) => goal.sessionId),
				);
	return goals.map((goal) => {
		const { authChainSnapshotJson: _omit, ...publicGoal } = goal;
		const resolved = contexts.get(goal.sessionId);
		return {
			blocking: true,
			context: {
				chatTitle: resolved?.chatTitle ?? null,
				sessionId: goal.sessionId,
				sessionTitle: resolved?.sessionTitle ?? null,
				surface: "goal",
			},
			expiresAt: null,
			goal: publicGoal,
			id: `goal:${goal.id}`,
			kind: "request",
			since: goal.updatedAt,
			source: "goal",
		};
	});
}

export async function loadRequestItems(ports: InboxPorts): Promise<InboxItem[]> {
	const db = requireDb(ports);
	const rows = await db
		.select()
		.from(requests)
		.where(eq(requests.status, "pending"))
		.orderBy(asc(requests.createdAt), asc(requests.id));
	return rows.map((row) => ({
		blocking: false,
		channelConnected: ports.channels.get(row.channelId)?.diagnostics().connected === true,
		context: EMPTY_INBOX_CONTEXT,
		expiresAt: null,
		id: `request:${row.id}`,
		kind: "request",
		request: row,
		since: row.createdAt,
		source: "request",
	}));
}

export async function loadMemoryItems(ports: InboxPorts): Promise<InboxItem[]> {
	const db = requireDb(ports);
	const [countRow] = await db
		.select({ total: sql<number>`count(*)` })
		.from(memories)
		.where(eq(memories.status, "pending"));
	const total = Number(countRow?.total ?? 0);
	if (total <= 0) return [];
	const rows = await db
		.select()
		.from(memories)
		.where(eq(memories.status, "pending"))
		.orderBy(asc(memories.createdAt), asc(memories.id))
		.limit(INBOX_MEMORY_LIST_CAP);
	if (rows.length === 0) return [];
	const mapped: MemoryRow[] = rows.map((row) => ({ ...row, pinned: row.pinned === 1 }));
	return [
		{
			blocking: false,
			context: EMPTY_INBOX_CONTEXT,
			expiresAt: null,
			id: "memory:pending",
			kind: "review",
			memories: mapped,
			since: rows[0]!.createdAt,
			source: "memory",
			total,
		},
	];
}

export async function loadUpgradeItems(ports: InboxPorts): Promise<InboxItem[]> {
	const latest = await ports.upgrades.status();
	if (latest === null || latest.status !== "ready") return [];
	const db = ports.database();
	const contexts =
		db !== undefined && latest.workspaceSessionId !== null
			? await resolveSessionContexts(db, [latest.workspaceSessionId])
			: new Map<string, InboxContext>();
	const resolved =
		latest.workspaceSessionId === null ? undefined : contexts.get(latest.workspaceSessionId);
	return [
		{
			blocking: false,
			context: {
				chatTitle: resolved?.chatTitle ?? null,
				sessionId: latest.workspaceSessionId,
				sessionTitle: resolved?.sessionTitle ?? null,
				surface: "maintenance",
			},
			expiresAt: null,
			id: `upgrade:${latest.id}`,
			kind: "approval",
			since: latest.updatedAt,
			source: "upgrade",
			upgrade: latest,
		},
	];
}

export async function loadHandledRequests(
	ports: InboxPorts,
	sinceIso: string,
	sinceMs: number,
): Promise<InboxHandled[]> {
	const db = requireDb(ports);
	const rows = await db
		.select({
			id: requests.id,
			requesterDisplayName: requests.requesterDisplayName,
			requesterExternalId: requests.requesterExternalId,
			resolvedAt: requests.resolvedAt,
			status: requests.status,
		})
		.from(requests)
		.where(
			and(
				inArray(requests.status, ["approved", "rejected"]),
				isNotNull(requests.resolvedAt),
				gte(requests.resolvedAt, sinceIso),
			),
		)
		.orderBy(desc(requests.resolvedAt), asc(requests.id))
		.limit(INBOX_HANDLED_LIMIT);

	const out: InboxHandled[] = [];
	for (const row of rows) {
		if (row.resolvedAt === null) continue;
		const resolvedMs = Date.parse(row.resolvedAt);
		if (!Number.isFinite(resolvedMs) || resolvedMs < sinceMs) continue;
		const displayName = row.requesterDisplayName?.trim();
		out.push({
			context: EMPTY_INBOX_CONTEXT,
			handledAt: row.resolvedAt,
			id: `request:${row.id}`,
			outcome: row.status === "approved" ? "approved" : "rejected",
			source: "request",
			subject:
				displayName !== undefined && displayName.length > 0 ? displayName : row.requesterExternalId,
		});
	}
	return out;
}

function parseAuditPayload(raw: string | null): Record<string, unknown> {
	if (raw === null || raw.length === 0) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

export async function loadHandledTasks(
	ports: InboxPorts,
	sinceIso: string,
	sinceMs: number,
): Promise<InboxHandled[]> {
	const db = requireDb(ports);
	const rows = await db
		.select({
			id: auditLog.id,
			occurredAt: auditLog.occurredAt,
			payloadJson: auditLog.payloadJson,
			targetId: auditLog.targetId,
		})
		.from(auditLog)
		.where(
			and(
				eq(auditLog.action, "agent_task.input_supplied"),
				eq(auditLog.result, "ok"),
				gte(auditLog.occurredAt, sinceIso),
			),
		)
		.orderBy(desc(auditLog.occurredAt), asc(auditLog.id))
		.limit(INBOX_HANDLED_LIMIT);

	const filtered = rows.filter((row) => {
		const ms = Date.parse(row.occurredAt);
		return Number.isFinite(ms) && ms >= sinceMs;
	});
	if (filtered.length === 0) return [];

	const taskIds = [
		...new Set(
			filtered
				.map((row) => row.targetId)
				.filter((id): id is string => id !== null && id.length > 0),
		),
	];
	const taskMap = new Map<
		string,
		{
			readonly ownerSessionId: string;
			readonly ownerSurface: InboxSurface;
			readonly toolName: string;
		}
	>();
	if (taskIds.length > 0) {
		const taskRows = await db
			.select({
				id: agentTasks.id,
				ownerSessionId: agentTasks.ownerSessionId,
				ownerSurface: agentTasks.ownerSurface,
				toolName: agentTasks.toolName,
			})
			.from(agentTasks)
			.where(inArray(agentTasks.id, taskIds));
		for (const row of taskRows) {
			taskMap.set(row.id, {
				ownerSessionId: row.ownerSessionId,
				ownerSurface: row.ownerSurface,
				toolName: row.toolName,
			});
		}
	}

	const parsedEntries = filtered.map((row) => {
		const payload = parseAuditPayload(row.payloadJson);
		const task = row.targetId === null ? undefined : taskMap.get(row.targetId);
		const sessionId =
			task?.ownerSessionId ??
			(typeof payload.sessionId === "string" && payload.sessionId.length > 0
				? payload.sessionId
				: null);
		return { payload, row, sessionId, task };
	});

	const sessionIds = parsedEntries
		.map((entry) => entry.sessionId)
		.filter((id): id is string => id !== null);
	const contexts = await resolveSessionContexts(db, sessionIds);

	return parsedEntries.map(({ payload, row, sessionId, task }) => {
		const hasInput = Object.hasOwn(payload, "inputSummary") && payload.inputSummary !== undefined;
		const outcome: InboxHandledOutcome =
			payload.approved === false
				? "denied"
				: hasInput
					? "answered"
					: payload.approved === true
						? "allowed"
						: "answered";
		const resolved = sessionId === null ? undefined : contexts.get(sessionId);
		return {
			context: {
				chatTitle: resolved?.chatTitle ?? null,
				sessionId,
				sessionTitle: resolved?.sessionTitle ?? null,
				surface: task?.ownerSurface ?? resolved?.surface ?? null,
			},
			handledAt: row.occurredAt,
			id: `task:${row.id}`,
			outcome,
			source: "task",
			subject: task?.toolName ?? row.targetId ?? "task",
		};
	});
}
