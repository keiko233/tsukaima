"use client";

import { createHarnessClient, HARNESS_EVENTS } from "@tanstack/ai-harness/client";
import {
	createSessionView,
	type SessionView,
	type SessionViewState,
	type ViewMessage,
	type ViewPart,
} from "@tanstack/ai-harness/view";
import { createStore, useSelector } from "@tanstack/react-store";
import type { HarnessSessionDescriptor } from "@tsukaima/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { runtimeUrl } from "./runtime-url";

export type HarnessConnectionHint = "reconnecting" | "resuming_from_cursor" | "stream_gap_reloaded";

export interface HarnessLiveTurn {
	readonly activities: SessionViewState["activities"];
	readonly connection: SessionViewState["connection"];
	readonly error?: string | undefined;
	readonly parts: readonly ViewPart[];
	readonly queuedTurns: number;
	readonly startedAtMs: number;
	readonly status: SessionViewState["status"];
	readonly threadId: string;
	readonly waitingInputs: SessionViewState["waitingInputs"];
}

export interface UseHarnessSessionOptions {
	readonly onTurnSettled?: (() => Promise<void> | void) | undefined;
}

export interface UseHarnessSessionResult {
	readonly activities: SessionViewState["activities"];
	readonly connection: SessionViewState["connection"];
	readonly error: string | undefined;
	readonly liveTurn: HarnessLiveTurn | undefined;
	readonly queuedTurns: number;
	readonly state: SessionViewState;
	readonly status: SessionViewState["status"];
	readonly statusHint: HarnessConnectionHint | undefined;
	readonly waitingInputs: SessionViewState["waitingInputs"];
}

export function createEmptySessionViewState(threadId = ""): SessionViewState {
	return {
		activities: [],
		agents: [],
		approvals: [],
		clientTools: [],
		commands: [],
		config: [],
		connection: "closed",
		interrupts: [],
		messages: [],
		models: [],
		plugins: {},
		questions: [],
		queuedTurns: 0,
		signIns: [],
		status: "idle",
		threadId,
		tools: [],
		waitingInputs: [],
		waits: [],
	};
}

function turnOperationBaseId(messageId: string): string | undefined {
	if (!messageId.startsWith("turn-")) return undefined;
	const colon = messageId.indexOf(":");
	return colon < 0 ? messageId : messageId.slice(0, colon);
}

function hasPendingToolOrUnsettledRound(
	message: Extract<ViewMessage, { role: "assistant" }>,
): boolean {
	if (message.parts.length === 0) return false;
	if (
		message.parts.some(
			(part) =>
				(part.type === "tool-call" &&
					(part.status === "running" || part.status === "needs-approval")) ||
				(part.type === "agent" && part.status === "running"),
		)
	) {
		return true;
	}
	const last = message.parts.at(-1);
	return last !== undefined && last.type !== "text";
}

function collectActiveTurnParts(
	messages: readonly ViewMessage[],
	active: boolean,
	settledMessageIds?: ReadonlySet<string>,
): ViewPart[] {
	const isSettled = (id: string) => settledMessageIds?.has(id) === true;
	const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
	const tail = messages.slice(lastUserIndex + 1);
	const assistantTail = tail.filter(
		(message): message is Extract<ViewMessage, { role: "assistant" }> =>
			message.role === "assistant",
	);
	if (assistantTail.length === 0) return [];

	let lastTurnIndex = -1;
	let lastTurnBase: string | undefined;
	for (let index = assistantTail.length - 1; index >= 0; index -= 1) {
		const candidate = assistantTail[index];
		if (candidate === undefined || isSettled(candidate.id)) continue;
		const base = turnOperationBaseId(candidate.id);
		if (base !== undefined) {
			lastTurnIndex = index;
			lastTurnBase = base;
			break;
		}
	}

	if (lastTurnIndex >= 0 && lastTurnBase !== undefined) {
		// Walk backwards from the active `turn-<op>` to include only contiguous saved mid-turn
		// tool rounds of this same turn (from a mid-turn reconnect), stopping immediately at any
		// settled historical message, earlier `turn-*` op, or completed final-text reply.
		const priorRounds: Extract<ViewMessage, { role: "assistant" }>[] = [];
		for (let index = lastTurnIndex - 1; index >= 0; index -= 1) {
			const prior = assistantTail[index];
			if (
				prior === undefined ||
				isSettled(prior.id) ||
				turnOperationBaseId(prior.id) !== undefined ||
				!hasPendingToolOrUnsettledRound(prior)
			) {
				break;
			}
			priorRounds.push(prior);
		}
		priorRounds.reverse();
		const parts: ViewPart[] = [];
		for (const prior of priorRounds) parts.push(...prior.parts);
		for (let index = lastTurnIndex; index < assistantTail.length; index += 1) {
			const entry = assistantTail[index];
			if (entry === undefined || isSettled(entry.id)) continue;
			const base = turnOperationBaseId(entry.id);
			if (base === lastTurnBase) {
				parts.push(...entry.parts);
			}
		}
		return parts;
	}

	if (!active) return [];
	// No `turn-` message has arrived yet; include only contiguous unsettled saved tool rounds at
	// the tail (mid-turn reconnect), never an already-settled or completed earlier turn.
	const tailRounds: Extract<ViewMessage, { role: "assistant" }>[] = [];
	for (let index = assistantTail.length - 1; index >= 0; index -= 1) {
		const entry = assistantTail[index];
		if (
			entry === undefined ||
			isSettled(entry.id) ||
			turnOperationBaseId(entry.id) !== undefined ||
			!hasPendingToolOrUnsettledRound(entry)
		) {
			break;
		}
		tailRounds.push(entry);
	}
	tailRounds.reverse();
	return tailRounds.flatMap((entry) => entry.parts);
}

/**
 * Project the active turn directly from `SessionViewState`.
 *
 * Returns `undefined` when the session is idle and settled so historical messages render from
 * the domain transcript without duplication, while holding a just-settled turn via `settledPending`
 * until the transcript query catches up (eliminating flicker at settlement).
 */
export function projectHarnessLiveTurn(
	state: SessionViewState,
	options: {
		readonly error?: string | undefined;
		readonly settledMessageIds?: ReadonlySet<string> | undefined;
		readonly settledPending?: boolean | undefined;
		readonly startedAtMs?: number | undefined;
	} = {},
): HarnessLiveTurn | undefined {
	const working = state.status === "running" || state.status === "requires_action";
	const active = working || options.settledPending === true || options.error !== undefined;
	if (!active) return undefined;

	const parts = collectActiveTurnParts(
		state.messages,
		working || options.settledPending === true,
		options.settledMessageIds,
	);
	return {
		activities: state.activities,
		connection: state.connection,
		...(options.error === undefined ? {} : { error: options.error }),
		parts,
		queuedTurns: state.queuedTurns,
		startedAtMs: options.startedAtMs ?? Date.now(),
		status: state.status,
		threadId: state.threadId,
		waitingInputs: state.waitingInputs,
	};
}

const HINT_CLEAR_MS = 3_000;

export function useHarnessSession(
	descriptor: HarnessSessionDescriptor | undefined,
	options?: UseHarnessSessionOptions,
): UseHarnessSessionResult {
	const stateStore = useMemo(() => createStore(createEmptySessionViewState()), []);
	const [statusHint, setStatusHint] = useState<HarnessConnectionHint | undefined>(undefined);
	const [error, setError] = useState<string | undefined>(undefined);
	const [settledPending, setSettledPending] = useState(false);
	const [settledMessageIds, setSettledMessageIds] = useState<ReadonlySet<string>>(() => new Set());
	const [startedAtMs, setStartedAtMs] = useState<number>(() => Date.now());
	const onTurnSettledRef = useRef(options?.onTurnSettled);

	useEffect(() => {
		onTurnSettledRef.current = options?.onTurnSettled;
	}, [options?.onTurnSettled]);

	useEffect(() => {
		if (descriptor === undefined) {
			stateStore.setState(() => createEmptySessionViewState());
			setStatusHint(undefined);
			setError(undefined);
			setSettledPending(false);
			setSettledMessageIds(new Set());
			return;
		}

		let disposed = false;
		let hintTimer: ReturnType<typeof setTimeout> | undefined;
		let wasRunning = false;
		let sawReconnect = false;
		let syncSeq = 0;
		let pendingSettle = false;
		let pendingSettleIds: string[] = [];
		let activeTurnBase: string | undefined;
		const knownSettled = new Set<string>();

		const commitSettledIds = (ids: readonly string[]) => {
			let changed = false;
			for (const id of ids) {
				if (!knownSettled.has(id)) {
					knownSettled.add(id);
					changed = true;
				}
			}
			if (changed && !disposed) setSettledMessageIds(new Set(knownSettled));
		};

		const scheduleHintClear = () => {
			if (hintTimer !== undefined) clearTimeout(hintTimer);
			hintTimer = setTimeout(() => {
				if (!disposed) setStatusHint(undefined);
			}, HINT_CLEAR_MS);
		};

		const sessionFetch: typeof fetch = Object.assign(
			(input: Parameters<typeof fetch>[0], init?: RequestInit) =>
				fetch(input, { ...init, credentials: "same-origin" }),
			{
				preconnect:
					typeof fetch.preconnect === "function" ? fetch.preconnect.bind(fetch) : fetch.preconnect,
			},
		);

		const client = createHarnessClient({
			fetch: sessionFetch,
			threadId: descriptor.threadId,
			url: runtimeUrl(descriptor.endpoint),
		});

		const wrappedSource: typeof client = {
			...client,
			events: async function* (eventOptions) {
				for await (const entry of client.events({
					...eventOptions,
					onConnection: (connection) => {
						if (!disposed) {
							if (connection === "reconnecting") {
								sawReconnect = true;
								if (hintTimer !== undefined) clearTimeout(hintTimer);
								setStatusHint("reconnecting");
							} else if (connection === "open" && sawReconnect) {
								sawReconnect = false;
								setStatusHint("resuming_from_cursor");
								scheduleHintClear();
							} else if (connection === "open") {
								setStatusHint(undefined);
							}
						}
						eventOptions?.onConnection?.(connection);
					},
				})) {
					if (
						!disposed &&
						entry.event.type === "CUSTOM" &&
						entry.event.name === HARNESS_EVENTS.gap
					) {
						setStatusHint("stream_gap_reloaded");
						scheduleHintClear();
					}
					yield entry;
				}
			},
		};

		const view: SessionView = createSessionView(wrappedSource);
		stateStore.setState(() => view.store.get());
		setStatusHint(undefined);
		setError(undefined);
		setSettledPending(false);
		setSettledMessageIds(new Set());

		const triggerSettlementSync = () => {
			if (disposed) return;
			const seq = ++syncSeq;
			pendingSettle = true;
			pendingSettleIds = view.store.get().messages.map((message) => message.id);
			setSettledPending(true);
			void Promise.resolve(onTurnSettledRef.current?.())
				.catch(() => undefined)
				.finally(() => {
					if (!disposed && syncSeq === seq) {
						pendingSettle = false;
						commitSettledIds(pendingSettleIds);
						pendingSettleIds = [];
						setSettledPending(false);
					}
				});
		};

		const subscription = view.store.subscribe((next) => {
			if (disposed) return;
			stateStore.setState(() => next);
			const running = next.status === "running" || next.status === "requires_action";
			if (running && !wasRunning) {
				if (pendingSettle && pendingSettleIds.length > 0) {
					commitSettledIds(pendingSettleIds);
					pendingSettleIds = [];
				}
				pendingSettle = false;
				activeTurnBase = undefined;
				setError(undefined);
				setSettledPending(false);
				setStartedAtMs(Date.now());
			} else if (!running && wasRunning) {
				activeTurnBase = undefined;
				triggerSettlementSync();
			} else if (running && wasRunning) {
				// Detect a queued follow-up turn starting back-to-back without dropping to idle.
				for (let index = next.messages.length - 1; index >= 0; index -= 1) {
					const candidate = next.messages[index];
					if (candidate?.role !== "assistant" || knownSettled.has(candidate.id)) continue;
					const base = turnOperationBaseId(candidate.id);
					if (base === undefined) continue;
					if (activeTurnBase !== undefined && activeTurnBase !== base) {
						const previousIds = next.messages
							.filter((entry) => turnOperationBaseId(entry.id) !== base)
							.map((entry) => entry.id);
						commitSettledIds(previousIds);
						pendingSettle = false;
						pendingSettleIds = [];
						setSettledPending(false);
						setStartedAtMs(Date.now());
					}
					activeTurnBase = base;
					break;
				}
			} else if (!running && !pendingSettle && next.threadId !== "" && next.messages.length > 0) {
				// Record history IDs only after the initial server snapshot has populated `threadId`,
				// so a mid-turn reconnect never marks saved rounds settled before `status: "running"`.
				commitSettledIds(next.messages.map((message) => message.id));
			}
			wasRunning = running;
		});

		const offTurnEnd = view.on("turnEnd", () => {
			triggerSettlementSync();
		});
		const offError = view.on("error", (message) => {
			if (!disposed) setError(message);
		});

		return () => {
			disposed = true;
			if (hintTimer !== undefined) clearTimeout(hintTimer);
			offTurnEnd();
			offError();
			subscription.unsubscribe();
			view.dispose();
			stateStore.setState(() => createEmptySessionViewState());
		};
	}, [
		descriptor?.endpoint,
		descriptor?.harness,
		descriptor?.surface,
		descriptor?.threadId,
		stateStore,
	]);

	const state = useSelector(stateStore, (snapshot) => snapshot);
	const liveTurn = useMemo(
		() =>
			descriptor === undefined
				? undefined
				: projectHarnessLiveTurn(state, {
						error,
						settledMessageIds,
						settledPending,
						startedAtMs,
					}),
		[descriptor, error, settledMessageIds, settledPending, startedAtMs, state],
	);

	return {
		activities: state.activities,
		connection: state.connection,
		error,
		liveTurn,
		queuedTurns: state.queuedTurns,
		state,
		status: state.status,
		statusHint,
		waitingInputs: state.waitingInputs,
	};
}
