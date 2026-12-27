"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { liveEventSchema, type LiveEvent } from "@tsukaima/contracts";
import type { PluginRow } from "@tsukaima/contracts";
import { useEffect } from "react";
import { orpc } from "./api";
import { setLiveBaseline } from "./live-baseline-store";
import { invalidateMessageLists, refreshMessageInCache } from "./message-cache";
import { updatePluginRowsWithStatus } from "./plugin-status-cache";
import { runtimeUrl } from "./runtime-url";
import { publishSessionStreamEvent } from "./tanstack-ai/session-stream-bus";

const EVENT_STREAM_URL = runtimeUrl("/events/stream");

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
	void Promise.all([
		queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.status.queryKey() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() }),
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
			publishSessionStreamEvent(
				event.sessionId,
				event.run?.settled ? "run.settled" : "message.received",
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
			void queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
			return;
		case "agent_task.updated":
			void queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() });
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

function createEventHandler(queryClient: QueryClient): (event: Event) => void {
	return (event) => {
		const parsed = parseEvent(event);
		if (parsed !== null) applyLiveEvent(queryClient, parsed);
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
		if (!enabled) return;
		const source = new EventSource(EVENT_STREAM_URL, { withCredentials: true });
		const handlers = EVENT_TYPES.map((type) => {
			const handler = createEventHandler(queryClient);
			source.addEventListener(type, handler);
			return [type, handler] as const;
		});
		return () => {
			for (const [type, handler] of handlers) source.removeEventListener(type, handler);
			source.close();
		};
	}, [enabled, queryClient]);
}
