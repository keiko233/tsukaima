"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { liveEventSchema, type LiveEvent } from "@tsukaima/contracts";
import type { PluginRow } from "@tsukaima/contracts";
import { useEffect } from "react";
import { orpc } from "./api";
import { applyRunDelta, getLiveRun, setLiveRun } from "./live-run-store";
import { setLiveBaseline } from "./live-baseline-store";
import { invalidateMessageLists, refreshMessageInCache } from "./message-cache";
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
	"session.baseline",
	"run.state",
	"run.delta",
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

/** Refetch only one conversation after its run gained durable rows or segments. */
function refreshSessionMessages(queryClient: QueryClient, sessionId: string): void {
	void invalidateMessageLists(queryClient, sessionId);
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
			queryClient.setQueryData(
				orpc.admin.plugins.list.queryKey(),
				rows.map((row) => (row.id === event.pluginId ? { ...row, status: event.status } : row)),
			);
			return;
		}
		case "schedule.changed":
			void queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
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
		case "run.state": {
			// Snapshot from the KV cache on connect, or the terminal `run: null`. Written to its
			// own store so a 100ms partial does not invalidate the transcript and diagnostics.
			const previousSegmentId = getLiveRun(event.sessionId)?.segmentId;
			setLiveRun(event.sessionId, event.run);
			const switchedSegment =
				event.run?.segmentId !== undefined && event.run.segmentId !== previousSegmentId;
			if (event.run === null || event.run.settled) {
				publishSessionStreamEvent(event.sessionId, "run.settled");
				refreshConversation(queryClient);
				refreshSessionMessages(queryClient, event.sessionId);
			} else if (switchedSegment) {
				publishSessionStreamEvent(event.sessionId, "segment.switched");
				// A steer froze the old segment and opened a new one; reload the transcript so the
				// steering message and both segments render in their durable order immediately.
				refreshSessionMessages(queryClient, event.sessionId);
			}
			return;
		}
		case "run.delta": {
			// Only the fields that moved arrive here. The store merges them and orders them by
			// revision, so a delta that races a reconnect snapshot never rewinds the view.
			const previousSegmentId = getLiveRun(event.sessionId)?.segmentId;
			applyRunDelta(event.sessionId, event.patch, event.revision);
			const nextSegmentId = getLiveRun(event.sessionId)?.segmentId;
			const switchedSegment =
				event.patch.segmentId !== undefined && nextSegmentId !== previousSegmentId;
			if (event.patch.settled === true) {
				publishSessionStreamEvent(event.sessionId, "run.settled");
				refreshConversation(queryClient);
				refreshSessionMessages(queryClient, event.sessionId);
			} else if (switchedSegment) {
				publishSessionStreamEvent(event.sessionId, "segment.switched");
				refreshSessionMessages(queryClient, event.sessionId);
			}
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
