import { EventType } from "@tanstack/ai/client";
import type { StreamChunk, UIMessage } from "@tanstack/ai/client";
import type {
	ChatHydrateOptions,
	ChatHydrationResult,
	RunAgentInputContext,
	SubscribeConnectionAdapter,
} from "@tanstack/ai-client";
import type {
	LiveRunState,
	MessageDeliveryMode,
	MessagePage,
	MessageSummary,
	RunSegmentSummary,
	SessionsAbortResult,
} from "@tsukaima/contracts";
import { getLiveRun, subscribeLiveRuns } from "../live-run-store";
import {
	deliveredTextsFor,
	liveRunMessageId,
	mapTimeline,
	stripDeliveredPreview,
} from "./tsukaima-messages";
import { subscribeSessionStream, type SessionStreamEvent } from "./session-stream-bus";

/** Matches the reverse-cursor page the WebUI transcript already requests. */
const HYDRATE_PAGE_SIZE = 40;

export interface TsukaimaSendInput {
	readonly mode?: MessageDeliveryMode;
	readonly references?: Array<{ messageId?: string; sessionId: string }>;
	readonly sessionId: string;
	readonly target: "tsukaima";
	readonly text: string;
}

export interface TsukaimaConnectionDeps {
	readonly fetchMessages: (input: {
		readonly sessionId: string;
		readonly cursor?: string;
		readonly limit?: number;
	}) => Promise<MessagePage>;
	readonly sendMessage: (input: TsukaimaSendInput) => Promise<MessageSummary>;
	readonly abort: (input: { readonly sessionId: string }) => Promise<SessionsAbortResult>;
	readonly getLiveRun: (sessionId: string) => LiveRunState | undefined;
	readonly subscribeLiveRuns: (listener: () => void) => () => void;
	readonly subscribeSessionStream: (
		sessionId: string,
		listener: (event: SessionStreamEvent) => void,
	) => () => void;
}

async function defaultDeps(): Promise<TsukaimaConnectionDeps> {
	return {
		abort: async (input) => {
			const { client } = await import("../api");
			return client.admin.sessions.abort(input);
		},
		fetchMessages: async (input) => {
			const { client } = await import("../api");
			return client.admin.sessions.messages(input);
		},
		getLiveRun,
		sendMessage: async (input) => {
			const { client } = await import("../api");
			return client.admin.sessions.send(input);
		},
		subscribeLiveRuns,
		subscribeSessionStream,
	};
}

/** State shared between `send` and the long-lived subscription. */
interface ConnectionControl {
	awaitingTerminal: boolean;
}

interface ToolStreamState {
	argumentsLength: number;
	ended: boolean;
	resultEmitted: boolean;
}

interface ActiveRunStream {
	readonly messageId: string;
	readonly runId: string;
	phaseKey: string;
	roundsKey: string;
	text: string;
	thinking: string;
	thinkingStarted: boolean;
	tools: Map<string, ToolStreamState>;
}

function isDeliveryMode(value: unknown): value is MessageDeliveryMode {
	return value === "steer" || value === "follow-up" || value === "interrupt";
}

function readReferences(value: unknown): TsukaimaSendInput["references"] | undefined {
	if (!Array.isArray(value)) return undefined;
	const references: Array<{ messageId?: string; sessionId: string }> = [];
	for (const entry of value) {
		if (entry === null || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.sessionId !== "string" || record.sessionId.length === 0) continue;
		references.push({
			...(typeof record.messageId === "string" && record.messageId.length > 0
				? { messageId: record.messageId }
				: {}),
			sessionId: record.sessionId,
		});
	}
	return references.length === 0 ? undefined : references;
}

function textOfMessage(message: UIMessage): string {
	if (!Array.isArray(message.parts)) return "";
	const texts: string[] = [];
	for (const part of message.parts) {
		if (part.type === "text" && part.content.trim().length > 0) texts.push(part.content);
	}
	return texts.join("\n").trim();
}

function latestUserText(messages: readonly unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message === null || typeof message !== "object") continue;
		const record = message as { parts?: unknown; role?: unknown };
		if (record.role !== "user" || !Array.isArray(record.parts)) continue;
		const text = textOfMessage(record as UIMessage);
		if (text.length > 0) return text;
	}
	return "";
}

function stableRunId(run: LiveRunState): string {
	return run.segmentId ?? `${run.runId ?? "live"}:${run.segmentIndex ?? 0}`;
}

function phaseKeyOf(run: LiveRunState): string {
	return JSON.stringify({
		attempt: run.attempt,
		failure: run.failure,
		model: run.model,
		phase: run.phase,
		retry: run.retry,
		settled: run.settled,
		status: run.status,
		triggerKind: run.triggerKind,
		turns: run.turns,
	});
}

function roundsKeyOf(run: LiveRunState): string {
	const rounds = run.rounds ?? [];
	return `${run.turns}:${rounds
		.map(
			(round) =>
				`${round.roundIndex}/${round.toolCalls.length}/${round.thinking?.length ?? 0}/${round.intermediateText?.length ?? 0}`,
		)
		.join(",")}`;
}

function phaseContent(run: LiveRunState): Record<string, unknown> {
	return {
		...(run.attempt === undefined ? {} : { attempt: run.attempt }),
		...(run.failure === undefined ? {} : { failure: run.failure }),
		...(run.model === undefined ? {} : { model: run.model }),
		...(run.phase === undefined ? {} : { phase: run.phase }),
		...(run.retry === undefined ? {} : { retry: run.retry }),
		...(run.segmentIndex === undefined ? {} : { segmentIndex: run.segmentIndex }),
		settled: run.settled,
		startedAtMs: run.startedAtMs,
		...(run.status === undefined ? {} : { status: run.status }),
		...(run.triggerKind === undefined ? {} : { triggerKind: run.triggerKind }),
		...(run.turns === undefined ? {} : { turns: run.turns }),
	};
}

function toolArguments(tool: {
	readonly argumentsText?: string | undefined;
	readonly callId: string;
	readonly toolName: string;
}): string {
	return tool.argumentsText ?? "";
}

function isPrefix(previous: string, next: string): boolean {
	return next.startsWith(previous);
}

function snapshotChunk(messages: UIMessage[]): StreamChunk {
	return { messages: messages as never, type: EventType.MESSAGES_SNAPSHOT };
}

function emitToolArguments(
	push: (chunk: StreamChunk) => void,
	callId: string,
	tool: { readonly argumentsText?: string | undefined },
	state: ToolStreamState,
): void {
	const argumentsText = toolArguments({ ...tool, callId, toolName: "" });
	if (argumentsText.length > state.argumentsLength) {
		push({
			delta: argumentsText.slice(state.argumentsLength),
			toolCallId: callId,
			type: EventType.TOOL_CALL_ARGS,
		});
		state.argumentsLength = argumentsText.length;
	}
}

/**
 * A TanStack AI subscribe connection backed by the Tsukaima transcript and live-run stores.
 *
 * `hydrate` reads the reverse-cursor transcript; `subscribe` translates live-run commits into
 * AG-UI chunks and republishes the transcript whenever a durable row lands. That combination
 * keeps `useChat({ connection, live: true })` updating for WebUI turns, IM/QQ turns, and
 * background replies alike.
 */
export function createTsukaimaConnection(
	sessionId: string,
	deps?: Partial<TsukaimaConnectionDeps>,
): SubscribeConnectionAdapter {
	let resolvedDeps: TsukaimaConnectionDeps | undefined;
	async function getDeps(): Promise<TsukaimaConnectionDeps> {
		if (resolvedDeps !== undefined) return resolvedDeps;
		const defaults = await defaultDeps();
		resolvedDeps = { ...defaults, ...deps };
		return resolvedDeps;
	}
	const control: ConnectionControl = { awaitingTerminal: false };

	return {
		cancelRun: async (run) => {
			const connection = await getDeps();
			await connection.abort({ sessionId: run.threadId || sessionId });
		},
		hydrate: async (threadId: string, options?: ChatHydrateOptions) => {
			const connection = await getDeps();
			const page = await connection.fetchMessages({
				limit: options?.limit ?? HYDRATE_PAGE_SIZE,
				sessionId: threadId,
				...(options?.before === undefined ? {} : { cursor: options.before }),
			});
			const liveRun = connection.getLiveRun(threadId);
			const active = liveRun !== undefined && !liveRun.settled ? liveRun : undefined;
			const result: ChatHydrationResult = {
				activeRun: active === undefined ? null : { runId: stableRunId(active) },
				interrupts: null,
				// The live overlay only belongs on the newest page; an older page is history.
				messages: mapTimeline({
					...(options?.before === undefined && active !== undefined ? { liveRun: active } : {}),
					messages: page.messages,
					runSegments: page.runSegments,
				}),
				page:
					page.nextCursor === null
						? { truncated: false }
						: { cursor: page.nextCursor, truncated: true },
			};
			return result;
		},
		send: async (
			messages: Array<UIMessage> | Array<unknown>,
			data: Record<string, any> | undefined,
			abortSignal: AbortSignal | undefined,
			runContext: RunAgentInputContext,
		) => {
			if (abortSignal?.aborted === true) return;
			const text = latestUserText(messages);
			if (text.length === 0) return;
			const mode = isDeliveryMode(data?.mode) ? data.mode : undefined;
			const references = readReferences(data?.references);
			control.awaitingTerminal = true;
			const connection = await getDeps();
			try {
				const result = await connection.sendMessage({
					...(mode === undefined ? {} : { mode }),
					...(references === undefined ? {} : { references }),
					sessionId: runContext.threadId || sessionId,
					target: "tsukaima",
					text,
				});
				const onSent = data?.onSent;
				if (typeof onSent === "function") onSent(result);
			} catch (error) {
				control.awaitingTerminal = false;
				throw error;
			}
		},
		subscribe: (abortSignal?: AbortSignal) =>
			streamSubscription(sessionId, getDeps, control, abortSignal),
	};
}

async function* streamSubscription(
	sessionId: string,
	getDeps: () => Promise<TsukaimaConnectionDeps>,
	control: ConnectionControl,
	abortSignal: AbortSignal | undefined,
): AsyncGenerator<StreamChunk> {
	const deps = await getDeps();
	const queue: StreamChunk[] = [];
	let wake: (() => void) | undefined;
	let closed = false;
	let active: ActiveRunStream | undefined;
	let latest: { messages: MessageSummary[]; runSegments: RunSegmentSummary[] } = {
		messages: [],
		runSegments: [],
	};
	let lastRun: LiveRunState | undefined;
	let chain: Promise<void> = Promise.resolve();

	const notify = () => {
		const resolve = wake;
		wake = undefined;
		resolve?.();
	};
	const push = (chunk: StreamChunk) => {
		if (closed) return;
		queue.push(chunk);
		notify();
	};
	const currentRun = () => deps.getLiveRun(sessionId);
	const delivered = (run: LiveRunState | undefined) => deliveredTextsFor(latest.messages, run);
	const liveText = (run: LiveRunState) =>
		stripDeliveredPreview(run.partialText ?? "", delivered(run));
	const phaseSnapshot = (run: LiveRunState): StreamChunk => ({
		activityType: "tsukaima.phase",
		content: phaseContent(run),
		// Stable per-session id so a phase update replaces the row instead of accumulating.
		messageId: `activity:${sessionId}:phase`,
		type: EventType.ACTIVITY_SNAPSHOT,
	});

	const finishActive = (run: LiveRunState | undefined, failed: boolean) => {
		if (active === undefined) return;
		push({ messageId: active.messageId, type: EventType.TEXT_MESSAGE_END });
		if (failed) {
			push({
				message: run?.failure ?? "The run ended without an answer.",
				type: EventType.RUN_ERROR,
			});
		} else {
			const cancelled =
				run?.status === "interrupted" || run?.status === "steered" || run?.status === "suppressed";
			push({
				...(cancelled ? { outcome: { type: "cancelled" as const } } : {}),
				runId: active.runId,
				threadId: sessionId,
				type: EventType.RUN_FINISHED,
			});
		}
		active = undefined;
		control.awaitingTerminal = false;
	};

	const beginActive = (run: LiveRunState) => {
		if (active !== undefined) finishActive(undefined, false);
		active = {
			messageId: liveRunMessageId(run),
			phaseKey: "",
			roundsKey: "",
			runId: stableRunId(run),
			text: "",
			thinking: "",
			thinkingStarted: false,
			tools: new Map(),
		};
		push({ runId: active.runId, threadId: sessionId, type: EventType.RUN_STARTED });
		push({
			messageId: active.messageId,
			role: "assistant",
			type: EventType.TEXT_MESSAGE_START,
		});
	};

	/** Re-anchor the processor after a snapshot reset, seeding text from the snapshot. */
	const rebase = (run: LiveRunState) => {
		if (active === undefined) return;
		push({ runId: active.runId, threadId: sessionId, type: EventType.RUN_STARTED });
		push({
			messageId: active.messageId,
			role: "assistant",
			type: EventType.TEXT_MESSAGE_START,
		});
		active.thinking = "";
		active.thinkingStarted = false;
		active.tools.clear();
		// The snapshot already carries the partial text and reasoning. Replaying the full text as
		// the next content delta replaces those parts in place, so start the tracked text empty.
		active.text = "";
		active.roundsKey = roundsKeyOf(run);
	};

	const refreshTranscript = async (): Promise<boolean> => {
		try {
			const page = await deps.fetchMessages({ limit: HYDRATE_PAGE_SIZE, sessionId });
			latest = { messages: page.messages, runSegments: page.runSegments };
			return true;
		} catch {
			return false;
		}
	};
	const emitSnapshot = (run: LiveRunState | undefined) => {
		push(
			snapshotChunk(
				mapTimeline({
					...(run === undefined ? {} : { liveRun: run }),
					messages: latest.messages,
					runSegments: latest.runSegments,
				}),
			),
		);
	};
	const resync = async (run: LiveRunState) => {
		if (!(await refreshTranscript())) return;
		emitSnapshot(run);
		rebase(run);
	};

	const emitToolEvents = (run: LiveRunState) => {
		if (active === undefined) return;
		const ensureStarted = (tool: { callId: string; toolName: string }): ToolStreamState => {
			let state = active?.tools.get(tool.callId);
			if (state === undefined) {
				state = { argumentsLength: 0, ended: false, resultEmitted: false };
				active?.tools.set(tool.callId, state);
				push({
					parentMessageId: active?.messageId ?? "",
					toolCallId: tool.callId,
					toolCallName: tool.toolName,
					type: EventType.TOOL_CALL_START,
				});
			}
			return state;
		};
		for (const draft of run.draftTools ?? []) {
			emitToolArguments(push, draft.callId, draft, ensureStarted(draft));
		}
		for (const tool of run.tools) {
			const state = ensureStarted(tool);
			emitToolArguments(push, tool.callId, tool, state);
			const done = tool.status === "done" || tool.isError === true;
			if (done && !state.ended) {
				state.ended = true;
				push({ toolCallId: tool.callId, type: EventType.TOOL_CALL_END });
			}
			const output = tool.output ?? "";
			if (done && !state.resultEmitted) {
				state.resultEmitted = true;
				push({
					content: output,
					messageId: active?.messageId ?? "",
					toolCallId: tool.callId,
					type: EventType.TOOL_CALL_RESULT,
				});
			}
		}
	};

	const emitRunDeltas = async (run: LiveRunState) => {
		if (active === undefined) return;
		const roundsKey = roundsKeyOf(run);
		if (active.roundsKey !== "" && active.roundsKey !== roundsKey) {
			// A round closed: the live partials were reset, so only a snapshot still carries
			// the finished round's reasoning and tools.
			await resync(run);
			return;
		}
		active.roundsKey = roundsKey;
		const phaseKey = phaseKeyOf(run);
		if (phaseKey !== active.phaseKey) {
			active.phaseKey = phaseKey;
			push(phaseSnapshot(run));
		}
		const thinking = run.partialThinking ?? "";
		if (!isPrefix(active.thinking, thinking)) {
			await resync(run);
			return;
		}
		if (thinking.length > active.thinking.length) {
			if (!active.thinkingStarted) {
				active.thinkingStarted = true;
				push({
					messageId: `${active.messageId}:thinking`,
					type: EventType.REASONING_START,
				});
				push({
					messageId: `${active.messageId}:thinking`,
					role: "reasoning",
					type: EventType.REASONING_MESSAGE_START,
				});
			}
			push({
				delta: thinking.slice(active.thinking.length),
				messageId: `${active.messageId}:thinking`,
				type: EventType.REASONING_MESSAGE_CONTENT,
			});
			active.thinking = thinking;
		}
		emitToolEvents(run);
		const text = liveText(run);
		if (!isPrefix(active.text, text)) {
			await resync(run);
			return;
		}
		if (text.length > active.text.length) {
			push({
				delta: text.slice(active.text.length),
				messageId: active.messageId,
				type: EventType.TEXT_MESSAGE_CONTENT,
			});
			active.text = text;
		}
	};

	const applyLiveRun = async (run: LiveRunState) => {
		if (run.settled) {
			if (active !== undefined && active.messageId === liveRunMessageId(run)) {
				await emitRunDeltas(run);
				push(phaseSnapshot(run));
				finishActive(run, run.failure !== undefined);
			} else if (run.failure !== undefined && (active !== undefined || control.awaitingTerminal)) {
				push({ message: run.failure, type: EventType.RUN_ERROR });
				active = undefined;
				control.awaitingTerminal = false;
			}
			return;
		}
		if (active === undefined || active.messageId !== liveRunMessageId(run)) {
			beginActive(run);
		}
		await emitRunDeltas(run);
	};

	const onLiveRunChange = () => {
		const run = deps.getLiveRun(sessionId);
		if (run === lastRun) return;
		lastRun = run;
		chain = chain
			.then(async () => {
				if (run === undefined) {
					if (active !== undefined) finishActive(lastRun, false);
					return;
				}
				await applyLiveRun(run);
			})
			.catch(() => {
				// A translation failure must not tear down the shared subscription.
			});
	};

	const onTranscript = (event: SessionStreamEvent) => {
		chain = chain
			.then(async () => {
				if (!(await refreshTranscript())) return;
				const run = deps.getLiveRun(sessionId);
				const live = run !== undefined && !run.settled ? run : undefined;
				emitSnapshot(live);
				if (live !== undefined) {
					if (active === undefined || active.messageId !== liveRunMessageId(live)) {
						beginActive(live);
					} else {
						rebase(live);
					}
					await emitRunDeltas(live);
					return;
				}
				// The durable transcript says the run is over. Finish the stream even when this
				// browser never saw a settled run state, so a steer/IM turn cannot leave the
				// processor generating forever.
				if (active !== undefined) {
					finishActive(undefined, false);
					return;
				}
				if (
					control.awaitingTerminal &&
					(event.reason === "run.settled" || event.reason === "after.reply")
				) {
					control.awaitingTerminal = false;
					const runId = `tsukaima:${sessionId}:send`;
					push({ runId, threadId: sessionId, type: EventType.RUN_STARTED });
					push({
						runId,
						threadId: sessionId,
						type: EventType.RUN_FINISHED,
					});
				}
			})
			.catch(() => {
				// Snapshot refresh is best-effort; the next event converges.
			});
	};

	const unsubscribeLive = deps.subscribeLiveRuns(onLiveRunChange);
	const unsubscribeTranscript = deps.subscribeSessionStream(sessionId, onTranscript);
	const onAbort = () => {
		closed = true;
		notify();
	};
	abortSignal?.addEventListener("abort", onAbort, { once: true });

	const initialRun = currentRun();
	lastRun = initialRun;
	if (initialRun !== undefined && !initialRun.settled) {
		await refreshTranscript();
		emitSnapshot(initialRun);
		beginActive(initialRun);
		rebase(initialRun);
		await emitRunDeltas(initialRun);
	}

	try {
		for (;;) {
			if (closed) break;
			const chunk = queue.shift();
			if (chunk !== undefined) {
				yield chunk;
				continue;
			}
			if (abortSignal?.aborted === true) break;
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	} finally {
		closed = true;
		abortSignal?.removeEventListener("abort", onAbort);
		unsubscribeLive();
		unsubscribeTranscript();
	}
}
