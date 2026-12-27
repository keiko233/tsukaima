import { and, eq, inArray } from "drizzle-orm";
import type {
	SessionQueueCancelOutput,
	SessionQueueItem,
	SessionQueueListOutput,
	SessionQueuePromoteOutput,
} from "@tsukaima/contracts";
import type { ConversationHostLike } from "@tsukaima/core";
import { messages, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type {
	QueuedInputEntry,
	WorkspaceQueueCancelStatus,
	WorkspaceQueuePromoteStatus,
} from "./workspace-queue.ts";

export interface SessionQueuePorts {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly database: TsukaimaDatabase;
	readonly host: ConversationHostLike | undefined;
	readonly onQueueChanged?: ((sessionId: string) => void) | undefined;
	readonly workspaceQueue?:
		| {
				readonly cancel: (sessionId: string, id: string) => Promise<WorkspaceQueueCancelStatus>;
				readonly isRunning?: (sessionId: string) => boolean;
				readonly list: (sessionId: string) => {
					readonly available: boolean;
					readonly items: readonly QueuedInputEntry[];
				};
				readonly promote: (sessionId: string, id: string) => Promise<WorkspaceQueuePromoteStatus>;
		  }
		| undefined;
}

export function queueMessageIdFromInputId(inputId: string): string {
	const separator = inputId.lastIndexOf("#");
	return separator < 0 ? inputId : inputId.slice(separator + 1);
}

function isAdminQueueSender(senderExternalId: string | null, actorId: string): boolean {
	if (senderExternalId === null) return false;
	return (
		senderExternalId === "webui-admin" ||
		senderExternalId === actorId ||
		senderExternalId.startsWith("admin:")
	);
}

async function assertAdminOwnedLocalQueueTarget(
	database: TsukaimaDatabase,
	chatKind: string,
	sessionId: string,
	id: string,
	actorId: string,
): Promise<
	| { readonly allowed: true; readonly messageId: string }
	| { readonly allowed: false; readonly status: "not_found" | "unsupported" }
> {
	if (chatKind !== "workspace" && chatKind !== "webui") {
		return { allowed: false, status: "unsupported" };
	}
	const messageId = queueMessageIdFromInputId(id);
	const [row] = await database
		.select({ senderExternalId: messages.senderExternalId })
		.from(messages)
		.where(and(eq(messages.conversationId, sessionId), eq(messages.id, messageId)))
		.limit(1);
	// Queued inputs without a message row are system work (hooks, resumes), never admin messages.
	if (row === undefined) return { allowed: false, status: "not_found" };
	if (!isAdminQueueSender(row.senderExternalId, actorId)) {
		return { allowed: false, status: "unsupported" };
	}
	return { allowed: true, messageId };
}

export async function listSessionQueue(
	ports: SessionQueuePorts,
	target: {
		readonly chatKind: string;
		readonly durableConversationId: string;
		readonly sessionId: string;
	},
): Promise<SessionQueueListOutput> {
	let available = true;
	let rawItems: readonly QueuedInputEntry[];
	if (target.chatKind === "workspace") {
		const result = ports.workspaceQueue?.list(target.sessionId);
		available = result?.available ?? false;
		rawItems = result?.items ?? [];
	} else {
		rawItems = ((await ports.host?.listWaitingInputs?.(target.durableConversationId)) ?? []).map(
			(entry) => ({ ...entry, createdAt: "" }),
		);
	}
	if (rawItems.length === 0) return { available, items: [] };
	const messageIds = rawItems.map((entry) => queueMessageIdFromInputId(entry.id));
	const rows = await ports.database
		.select({
			contentText: messages.contentText,
			id: messages.id,
			occurredAt: messages.occurredAt,
		})
		.from(messages)
		.where(and(eq(messages.conversationId, target.sessionId), inArray(messages.id, messageIds)));
	const byId = new Map(rows.map((row) => [row.id, row]));
	const fallbackAt = new Date().toISOString();
	const items: SessionQueueItem[] = rawItems.map((entry) => {
		const row = byId.get(queueMessageIdFromInputId(entry.id));
		return {
			createdAt: row?.occurredAt ?? (entry.createdAt || fallbackAt),
			delivery: entry.delivery,
			id: entry.id,
			text: row?.contentText ?? entry.text,
		};
	});
	return { available, items };
}

export async function cancelSessionQueuedMessage(
	ports: SessionQueuePorts,
	target: {
		readonly actorId: string;
		readonly chatKind: string;
		readonly durableConversationId: string;
		readonly id: string;
		readonly sessionId: string;
	},
): Promise<SessionQueueCancelOutput> {
	const guard = await assertAdminOwnedLocalQueueTarget(
		ports.database,
		target.chatKind,
		target.sessionId,
		target.id,
		target.actorId,
	);
	if (!guard.allowed) {
		await ports.audit?.({
			action: "session.queue.cancel",
			actorId: target.actorId,
			actorKind: "user",
			payload: { chatKind: target.chatKind, messageId: target.id, status: guard.status },
			reason: guard.status,
			result: "denied",
			targetId: target.sessionId,
			targetKind: "session",
		});
		return { ok: false, status: guard.status };
	}
	const status =
		target.chatKind === "workspace"
			? ((await ports.workspaceQueue?.cancel(target.sessionId, target.id)) ?? "not_found")
			: ((await ports.host?.cancelWaitingInput?.(target.durableConversationId, target.id)) ??
				"not_found");
	if (status === "cancelled") {
		// `messages.delivery_status` has no `cancelled` state; delete only after the atomic queue cancel succeeds.
		await ports.database
			.delete(messages)
			.where(and(eq(messages.conversationId, target.sessionId), eq(messages.id, guard.messageId)));
		ports.onQueueChanged?.(target.sessionId);
		await ports.audit?.({
			action: "session.queue.cancel",
			actorId: target.actorId,
			actorKind: "user",
			payload: { chatKind: target.chatKind, messageId: target.id },
			result: "ok",
			targetId: target.sessionId,
			targetKind: "session",
		});
		return { ok: true, status };
	}
	await ports.audit?.({
		action: "session.queue.cancel",
		actorId: target.actorId,
		actorKind: "user",
		payload: { chatKind: target.chatKind, messageId: target.id, status },
		reason: status,
		result: "denied",
		targetId: target.sessionId,
		targetKind: "session",
	});
	return { ok: false, status };
}

export async function promoteSessionQueuedMessage(
	ports: SessionQueuePorts,
	target: {
		readonly actorId: string;
		readonly chatKind: string;
		readonly durableConversationId: string;
		readonly id: string;
		readonly sessionId: string;
	},
): Promise<SessionQueuePromoteOutput> {
	const guard = await assertAdminOwnedLocalQueueTarget(
		ports.database,
		target.chatKind,
		target.sessionId,
		target.id,
		target.actorId,
	);
	if (!guard.allowed) {
		await ports.audit?.({
			action: "session.queue.promote",
			actorId: target.actorId,
			actorKind: "user",
			payload: { chatKind: target.chatKind, messageId: target.id, status: guard.status },
			reason: guard.status,
			result: "denied",
			targetId: target.sessionId,
			targetKind: "session",
		});
		return { ok: false, status: guard.status };
	}
	const status =
		target.chatKind === "workspace"
			? ((await ports.workspaceQueue?.promote(target.sessionId, target.id)) ?? "not_found")
			: ((await ports.host?.promoteWaitingInput?.(target.durableConversationId, target.id)) ??
				"not_found");
	if (status === "promoted") {
		await ports.database
			.update(messages)
			.set({ deliveryMode: "steer", updatedAt: new Date().toISOString() })
			.where(and(eq(messages.conversationId, target.sessionId), eq(messages.id, guard.messageId)));
		ports.onQueueChanged?.(target.sessionId);
		await ports.audit?.({
			action: "session.queue.promote",
			actorId: target.actorId,
			actorKind: "user",
			payload: { chatKind: target.chatKind, messageId: target.id },
			result: "ok",
			targetId: target.sessionId,
			targetKind: "session",
		});
		return { ok: true, status };
	}
	await ports.audit?.({
		action: "session.queue.promote",
		actorId: target.actorId,
		actorKind: "user",
		payload: { chatKind: target.chatKind, messageId: target.id, status },
		reason: status,
		result: "denied",
		targetId: target.sessionId,
		targetKind: "session",
	});
	return { ok: false, status };
}
