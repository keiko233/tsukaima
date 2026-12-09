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

function collectActiveTurnParts(messages: readonly ViewMessage[], active: boolean): ViewPart[] {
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
		if (candidate === undefined) continue;
		const base = turnOperationBaseId(candidate.id);
		if (base !== undefined) {
			lastTurnIndex = index;
			lastTurnBase = base;
			break;
		}
	}

	if (lastTurnIndex >= 0 && lastTurnBase !== undefined) {
		const parts: ViewPart[] = [];
		// When reconnecting mid-turn, earlier tool rounds of the same turn loaded from
		// `transcript()` sit immediately before the live `turn-<op>` message with tool calls.
		for (let index = 0; index < lastTurnIndex; index += 1) {
			const prior = assistantTail[index];
			if (prior !== undefined && hasPendingToolOrUnsettledRound(prior)) {
				parts.push(...prior.parts);
			}
		}
		for (let index = lastTurnIndex; index < assistantTail.length; index += 1) {
			const entry = assistantTail[index];
			if (entry === undefined) continue;
			const base = turnOperationBaseId(entry.id);
			if (base === lastTurnBase) {
				parts.push(...entry.parts);
			}
		}
		return parts;
	}

	if (!active) return [];
	// No `turn-` message has arrived yet; include saved mid-turn tool rounds only, never a
	// completed previous turn that already ended with final text.
	const lastAssistant = assistantTail.at(-1);
	if (lastAssistant !== undefined && hasPendingToolOrUnsettledRound(lastAssistant)) {
		return assistantTail.flatMap((entry) =>
			hasPendingToolOrUnsettledRound(entry) ? entry.parts : [],
		);
	}
	return [];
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
		readonly settledPending?: boolean | undefined;
		readonly startedAtMs?: number | undefined;
	} = {},
): HarnessLiveTurn | undefined {
	const working = state.status === "running" || state.status === "requires_action";
	const active = working || options.settledPending === true || options.error !== undefined;
	if (!active) return undefined;

	const parts = collectActiveTurnParts(state.messages, working || options.settledPending === true);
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
			return;
		}

		let disposed = false;
		let hintTimer: ReturnType<typeof setTimeout> | undefined;
		let wasRunning = false;
		let sawReconnect = false;
		let syncSeq = 0;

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

		const triggerSettlementSync = () => {
			if (disposed) return;
			const seq = ++syncSeq;
			setSettledPending(true);
			void Promise.resolve(onTurnSettledRef.current?.())
				.catch(() => undefined)
				.finally(() => {
					if (!disposed && syncSeq === seq) {
						setSettledPending(false);
					}
				});
		};

		const subscription = view.store.subscribe((next) => {
			if (disposed) return;
			stateStore.setState(() => next);
			const running = next.status === "running" || next.status === "requires_action";
			if (running && !wasRunning) {
				setError(undefined);
				setSettledPending(false);
				setStartedAtMs(Date.now());
			} else if (!running && wasRunning) {
				triggerSettlementSync();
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
						settledPending,
						startedAtMs,
					}),
		[descriptor, error, settledPending, startedAtMs, state],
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
