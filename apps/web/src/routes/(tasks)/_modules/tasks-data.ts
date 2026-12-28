"use client";

import { useQuery } from "@tanstack/react-query";
import type { AgentTaskDriver, AgentTaskStatus } from "@tsukaima/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import {
	GOALS_LIST_MAX_LIMIT,
	HISTORY_SOURCE_LIMIT,
	SCHEDULES_LIST_MAX_LIMIT,
	TASKS_LIST_MAX_LIMIT,
	TERMINAL_AGENT_TASK_STATUSES,
	isGoalTerminal,
} from "./tasks-format";

export {
	GOALS_LIST_MAX_LIMIT,
	HISTORY_SOURCE_LIMIT,
	SCHEDULES_LIST_MAX_LIMIT,
	TASKS_LIST_MAX_LIMIT,
};

export function tasksNowListQueryOptions(filters?: {
	readonly driver?: AgentTaskDriver;
	readonly sessionId?: string;
	readonly status?: AgentTaskStatus;
}) {
	return orpc.admin.tasks.list.queryOptions({
		input: {
			limit: TASKS_LIST_MAX_LIMIT,
			...(filters?.sessionId ? { sessionId: filters.sessionId } : {}),
			...(filters?.driver ? { driver: filters.driver } : {}),
			...(filters?.status ? { statuses: [filters.status] } : {}),
		},
	});
}

export function tasksHistoryListQueryOptions() {
	return orpc.admin.tasks.list.queryOptions({
		input: {
			limit: HISTORY_SOURCE_LIMIT,
			statuses: [...TERMINAL_AGENT_TASK_STATUSES],
		},
	});
}

export function schedulesListQueryOptions(sessionId?: string) {
	return orpc.admin.schedules.list.queryOptions({
		input: {
			limit: SCHEDULES_LIST_MAX_LIMIT,
			...(sessionId ? { sessionId } : {}),
		},
	});
}

export function activeSchedulesListQueryOptions() {
	return orpc.admin.schedules.list.queryOptions({
		input: {
			limit: SCHEDULES_LIST_MAX_LIMIT,
			status: "active",
		},
	});
}

export function goalsListQueryOptions(limit: number = GOALS_LIST_MAX_LIMIT) {
	return orpc.admin.goals.list.queryOptions({
		input: { limit: Math.min(limit, GOALS_LIST_MAX_LIMIT) },
	});
}

export function useChatTitleLookup() {
	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));
	return useMemo(() => {
		const map = new Map<string, { title: string; kind: string }>();
		for (const chat of chats.data ?? []) {
			for (const session of chat.sessions) {
				map.set(session.id, { title: chat.title, kind: chat.kind });
			}
		}
		return map;
	}, [chats.data]);
}

export function useTickingNow(enabled: boolean, intervalMs = 1_000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!enabled) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [enabled, intervalMs]);
	return now;
}

/** Counts shown in the Tasks sidebar navigation rows (independent queries). */
export function useTasksSidebarCounts() {
	const tasks = useQuery(tasksNowListQueryOptions());
	const goals = useQuery(goalsListQueryOptions());
	const schedules = useQuery(schedulesListQueryOptions());

	const nowCount = useMemo(() => {
		if (!tasks.data && !goals.data) return undefined;
		const activeTasks = (tasks.data?.tasks ?? []).filter(
			(t) => t.status === "running" || t.status === "queued" || t.status === "waiting_input",
		).length;
		const activeGoals = (goals.data ?? []).filter((g) => !isGoalTerminal(g.status)).length;
		return activeTasks + activeGoals;
	}, [goals.data, tasks.data]);

	const schedulesCount = useMemo(() => {
		if (!schedules.data) return undefined;
		return schedules.data.schedules.filter((s) => s.status === "active" || s.status === "paused")
			.length;
	}, [schedules.data]);

	const goalsCount = useMemo(() => {
		if (!goals.data) return undefined;
		return goals.data.filter((g) => !isGoalTerminal(g.status)).length;
	}, [goals.data]);

	return {
		nowCount,
		schedulesCount,
		goalsCount,
	};
}

/**
 * P-TK-03: Defers group re-bucketing for 1 s after a row changes group, and never moves
 * rows while focus is inside the list container. Initial data renders immediately, and
 * updates that keep the same group membership (such as ticking timers) pass through live.
 */
export function useDeferredGroups<T>(
	value: T,
	signature: string,
	ready: boolean,
	delayMs = 1_000,
): {
	readonly value: T;
	readonly onFocusCapture: () => void;
	readonly onBlurCapture: () => void;
} {
	const [state, setState] = useState<{ value: T; signature: string }>({ value, signature });
	const initializedRef = useRef(false);
	const focusedRef = useRef(false);
	const pendingRef = useRef<{ value: T; signature: string } | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearTimer = () => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	};

	useEffect(() => {
		if (!ready) return;
		if (!initializedRef.current) {
			initializedRef.current = true;
			clearTimer();
			pendingRef.current = null;
			setState({ value, signature });
			return;
		}
		if (signature === state.signature) {
			clearTimer();
			pendingRef.current = null;
			if (!Object.is(value, state.value)) {
				setState({ value, signature });
			}
			return;
		}
		pendingRef.current = { value, signature };
		if (focusedRef.current) return;
		if (timerRef.current !== null) return;
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			if (!focusedRef.current && pendingRef.current !== null) {
				setState(pendingRef.current);
				pendingRef.current = null;
			}
		}, delayMs);
	}, [delayMs, ready, signature, state.signature, state.value, value]);

	useEffect(() => clearTimer, []);

	return {
		value: state.value,
		onFocusCapture: () => {
			focusedRef.current = true;
		},
		onBlurCapture: () => {
			focusedRef.current = false;
			if (pendingRef.current !== null && timerRef.current === null) {
				timerRef.current = setTimeout(() => {
					timerRef.current = null;
					if (!focusedRef.current && pendingRef.current !== null) {
						setState(pendingRef.current);
						pendingRef.current = null;
					}
				}, delayMs);
			}
		},
	};
}
