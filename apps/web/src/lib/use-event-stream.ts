"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { liveEventSchema, type LiveEvent } from "@tsukaima/contracts";
import type { PluginRow } from "@tsukaima/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { orpc } from "./api";
import { setLiveBaseline } from "./live-baseline-store";
import { invalidateMessageLists, refreshMessageInCache } from "./message-cache";
import { updatePluginRowsWithStatus } from "./plugin-status-cache";
import { runtimeUrl } from "./runtime-url";
import {
	clearLiveRunningSessions,
	setLiveSessionRunning,
} from "./tanstack-ai/running-sessions-store";
import { publishSessionStreamEvent } from "./tanstack-ai/session-stream-bus";

const DISCONNECT_DELAY_MS = 3_000;

export interface ConnectionState {
	readonly connected: boolean;
	readonly disconnected: boolean;
	readonly lastEventAt: string | null;
	readonly retry: () => void;
}

const listeners = new Set<() => void>();
let currentRetry: () => void = () => {};
let snapshotState: ConnectionState = {
	connected: true,
	disconnected: false,
	lastEventAt: null,
	retry: () => currentRetry(),
};

function setConnectionState(
	partial: Partial<Pick<ConnectionState, "connected" | "lastEventAt">>,
): void {
	const nextConnected = partial.connected ?? snapshotState.connected;
	const nextLastEventAt =
		partial.lastEventAt === undefined ? snapshotState.lastEventAt : partial.lastEventAt;
	if (nextConnected === snapshotState.connected && nextLastEventAt === snapshotState.lastEventAt) {
		return;
	}
	snapshotState = {
		connected: nextConnected,
		disconnected: !nextConnected,
		lastEventAt: nextLastEventAt,
		retry: () => currentRetry(),
	};
	for (const listener of listeners) listener();
}

function subscribeConnection(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getConnectionSnapshot(): ConnectionState {
	return snapshotState;
}

/** Returns connection state and `retry()`; pages disable server-mutating actions when `disconnected` is true (P-SH-17). */
export function useConnection(): ConnectionState {
	return useSyncExternalStore(subscribeConnection, getConnectionSnapshot, getConnectionSnapshot);
}

const EVENT_TYPES = [
	"snapshot",
	"heartbeat",
	"message.received",
	"activity.opened",
	"activity.closed",
	"before.reply",
	"after.reply",
	"plugin.status",
	"schedule.changed",
	"tools.changed",
	"run.state",
	"session.baseline",
	"workspace.status",
	"goal.updated",
	"agent_task.updated",
	"inbox.changed",
	"queue.changed",
] as const;

function refreshConversation(queryClient: QueryClient): void {
	void Promise.all([
		queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.status.queryKey() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
	]);
}

function refreshDiagnostics(queryClient: QueryClient): void {
	void Promise.all([
		queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.status.queryKey() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.logs.queryKey() }),
	]);
}

function refreshSnapshot(queryClient: QueryClient): void {
	clearLiveRunningSessions();
	void Promise.all([
		queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.status.queryKey() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
		invalidateMessageLists(queryClient),
	]);
}

function applyLiveEvent(queryClient: QueryClient, event: LiveEvent): void {
	switch (event.type) {
		case "snapshot":
			refreshSnapshot(queryClient);
			return;
		case "heartbeat":
			// Channel connection state and the request inbox have no host hook yet; use the
			// existing event channel as a low-frequency resync instead of per-widget polling.
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.status.queryKey() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
			]);
			return;
		case "message.received":
			publishSessionStreamEvent(event.sessionId, "message.received");
			refreshConversation(queryClient);
			// Channel events carry the platform message id, so the server resolves either that or
			// a local row id from this one lookup.
			void refreshMessageInCache(queryClient, event.sessionId, { messageId: event.messageId });
			return;
		case "activity.opened":
		case "activity.closed":
			refreshDiagnostics(queryClient);
			return;
		case "before.reply":
			// The row is already persisted, but its delivery status is still moving. Wait for
			// `after.reply` instead of refetching the transcript twice for one answer.
			refreshConversation(queryClient);
			return;
		case "run.state":
			setLiveSessionRunning(event.sessionId, Boolean(event.run && !event.run.settled));
			publishSessionStreamEvent(
				event.sessionId,
				event.run === null || event.run.settled ? "run.settled" : "message.received",
			);
			return;
		case "after.reply":
			publishSessionStreamEvent(event.sessionId, "after.reply");
			refreshConversation(queryClient);
			void refreshMessageInCache(queryClient, event.sessionId, {
				durableEntryId: event.entryId,
			});
			return;
		case "plugin.status": {
			const rows = queryClient.getQueryData<PluginRow[]>(orpc.admin.plugins.list.queryKey());
			if (rows === undefined) {
				void queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
				return;
			}
			const nextRows = updatePluginRowsWithStatus(rows, event.pluginId, event.status);
			if (nextRows !== null) {
				queryClient.setQueryData(orpc.admin.plugins.list.queryKey(), nextRows);
			}
			return;
		}
		case "schedule.changed":
			void queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
			return;
		case "workspace.status":
			void queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			return;
		case "goal.updated":
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
			]);
			return;
		case "agent_task.updated":
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
			]);
			return;
		case "inbox.changed":
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
			]);
			return;
		case "queue.changed":
			void queryClient.invalidateQueries({
				queryKey: orpc.admin.sessions.queue.key({ input: { sessionId: event.sessionId } }),
			});
			return;
		case "tools.changed":
			void Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.tools.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.contextStats.key() }),
			]);
			return;
		case "session.baseline": {
			publishSessionStreamEvent(event.sessionId, "session.baseline");
			// Written to its own store first so the banner updates immediately; the settled state
			// then invalidates the queries that carry the same value for a client that missed it.
			setLiveBaseline(event.sessionId, event.baseline);
			void Promise.all([
				// The rollover also created the session itself, so the chat tree has to catch up.
				queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.get.key({ input: { sessionId: event.sessionId } }),
				}),
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.messages.key({ input: { sessionId: event.sessionId } }),
				}),
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({
						input: { sessionId: event.sessionId },
					}),
				}),
			]);
			return;
		}
	}
}

function parseEvent(event: Event): LiveEvent | null {
	try {
		const parsed = liveEventSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function createEventHandler(
	queryClient: QueryClient,
	onEvent: (event: LiveEvent) => void,
): (event: Event) => void {
	return (event) => {
		const parsed = parseEvent(event);
		if (parsed !== null) {
			onEvent(parsed);
			applyLiveEvent(queryClient, parsed);
		}
	};
}

/**
 * One authenticated EventSource for the whole WebUI. EventSource handles reconnect itself; the
 * server sends a fresh snapshot on every connection, which refreshes any state missed while
 * offline. The effect is a no-op on the login screen.
 */
export function useEventStream(enabled: boolean): void {
	const queryClient = useQueryClient();

	useEffect(() => {
		if (!enabled) {
			setConnectionState({ connected: true });
			currentRetry = () => {};
			return;
		}
		let source: EventSource | null = null;
		let handlers: (readonly [string, (event: Event) => void])[] = [];
		let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let disposed = false;

		const clearDisconnectTimer = () => {
			if (disconnectTimer !== null) {
				clearTimeout(disconnectTimer);
				disconnectTimer = null;
			}
		};

		const clearReconnectTimer = () => {
			if (reconnectTimer !== null) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
		};

		const scheduleReconnect = () => {
			if (disposed || reconnectTimer !== null) return;
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (!disposed) connect();
			}, DISCONNECT_DELAY_MS);
		};

		const handleError = () => {
			if (disposed) return;
			if (disconnectTimer === null) {
				disconnectTimer = setTimeout(() => {
					disconnectTimer = null;
					if (!disposed) setConnectionState({ connected: false });
				}, DISCONNECT_DELAY_MS);
			}
			// After a non-200 response (such as a proxy 502), EventSource enters CLOSED and stops
			// retrying permanently; reopen it every 3 s while CLOSED (P-SH-17).
			if (source !== null && source.readyState === EventSource.CLOSED) {
				scheduleReconnect();
			}
		};

		const handleEvent = (event: LiveEvent) => {
			if (event.type === "snapshot") {
				clearDisconnectTimer();
				clearReconnectTimer();
				setConnectionState({ connected: true, lastEventAt: event.timestamp });
				return;
			}
			setConnectionState({ lastEventAt: event.timestamp });
		};

		const cleanupSource = () => {
			if (source === null) return;
			for (const [type, handler] of handlers) source.removeEventListener(type, handler);
			source.removeEventListener("error", handleError);
			source.close();
			source = null;
			handlers = [];
		};

		function connect() {
			if (disposed) return;
			cleanupSource();
			clearDisconnectTimer();
			clearReconnectTimer();
			const nextSource = new EventSource(runtimeUrl("/events/stream"), { withCredentials: true });
			const nextHandlers = EVENT_TYPES.map((type) => {
				const handler = createEventHandler(queryClient, handleEvent);
				nextSource.addEventListener(type, handler);
				return [type, handler] as const;
			});
			nextSource.addEventListener("error", handleError);
			source = nextSource;
			handlers = nextHandlers;
		}

		currentRetry = connect;
		connect();

		return () => {
			disposed = true;
			clearDisconnectTimer();
			clearReconnectTimer();
			cleanupSource();
			currentRetry = () => {};
		};
	}, [enabled, queryClient]);
}
