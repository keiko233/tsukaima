"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { orpc } from "@/lib/api";
import { startOfLocalDayIso } from "./inbox-helpers";

export function inboxFeedQueryOptions() {
	return orpc.admin.inbox.list.queryOptions({
		input: { handledSince: startOfLocalDayIso() },
	});
}

export function useInboxFeed() {
	return useQuery(inboxFeedQueryOptions());
}

export function useInvalidateInbox() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.tasks.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() }),
		]);
}

/**
 * Returns the current epoch ms and re-renders at `intervalMs`.
 */
export function useNowTick(intervalMs: number): number {
	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs);
		return () => window.clearInterval(timer);
	}, [intervalMs]);
	return nowMs;
}
