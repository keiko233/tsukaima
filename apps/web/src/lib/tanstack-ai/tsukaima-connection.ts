import { EventType } from "@tanstack/ai/client";
import type { StreamChunk, UIMessage } from "@tanstack/ai/client";
import type { ViewPart } from "@tanstack/ai-harness/view";
import type {
	ChatHydrateOptions,
	ChatHydrationResult,
	RunAgentInputContext,
	SubscribeConnectionAdapter,
} from "@tanstack/ai-client";
import type {
	MessageDeliveryMode,
	MessagePage,
	MessageSummary,
	RunSegmentSummary,
	SessionsAbortResult,
} from "@tsukaima/contracts";
import type { HarnessLiveTurn } from "../use-harness-session";
import { getHarnessLiveTurn, subscribeHarnessLiveTurns } from "./harness-turn-store";
import {
	deliveredTextsFor,
	harnessTurnPhase,
	mapTimeline,
	stripDeliveredPreview,
	TSUKAIMA_ACTIVITY,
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
	readonly getHarnessLiveTurn: (sessionId: string) => HarnessLiveTurn | undefined;
	readonly subscribeHarnessLiveTurns: (listener: () => void) => () => void;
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
		getHarnessLiveTurn,
		sendMessage: async (input) => {
			const { client } = await import("../api");
			return client.admin.sessions.send(input);
		},
		subscribeHarnessLiveTurns,
		subscribeSessionStream,
	};
}

/** State shared between `send` and the long-lived subscription. */
interface ConnectionControl {
	awaitingTerminal: boolean;
}

interface ToolStreamState {
	args: string;
	ended: boolean;
	name: string;
	result: string;
	resultEmitted: boolean;
}

/** What the AG-UI stream has already told the processor about the live turn. */
interface LiveProjection {
	readonly messageId: string;
	readonly runId: string;
	structure: string;
	reasonings: string[];
	text: string;
	phaseKey: string;
	tools: Map<string, ToolStreamState>;
}

interface LiveShape {
	readonly messageId: string;
	readonly runId: string;
	readonly structure: string;
	readonly reasonings: string[];
	readonly text: string;
	readonly tools: Map<string, ToolStreamState>;
	readonly phaseKey: string;
	readonly working: boolean;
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

function isPrefix(previous: string, next: string): boolean {
	return next.startsWith(previous);
}

function snapshotChunk(messages: UIMessage[]): StreamChunk {
	return { messages: messages as never, type: EventType.MESSAGES_SNAPSHOT };
}

function liveMessageId(turn: HarnessLiveTurn): string {
	return `live:${turn.threadId}`;
}

function liveRunId(turn: HarnessLiveTurn): string {
	return `harness:${turn.threadId}:${turn.startedAtMs}`;
}

function isWorking(turn: HarnessLiveTurn): boolean {
	return (
		(turn.status === "running" || turn.status === "requires_action") && turn.error === undefined
	);
}

function formatToolResult(result: unknown): string {
	if (result === undefined || result === null) return "";
	if (typeof result === "string") return result;
	try {
		return JSON.stringify(result, null, 2);
	} catch {
		return String(result);
	}
}

function formatToolArgs(part: Extract<ViewPart, { type: "tool-call" }>): string {
	if (part.argsText.trim().length > 0) return part.argsText;
	if (part.args === undefined) return "";
	try {
		return JSON.stringify(part.args);
	} catch {
		return String(part.args);
	}
}

function structureOf(parts: readonly ViewPart[]): string {
	return parts
		.map((part) => {
			if (part.type === "tool-call") return `tool:${part.id}`;
			if (part.type === "agent") return `agent:${part.id}`;
			return part.type;
		})
		.join("|");
}

function liveShape(turn: HarnessLiveTurn, delivered: readonly string[]): LiveShape {
	const trailing = turn.parts.at(-1);
	const body = trailing?.type === "text" ? turn.parts.slice(0, -1) : turn.parts;
	const reasonings: string[] = [];
	const tools = new Map<string, ToolStreamState>();
	for (const part of body) {
		if (part.type === "reasoning") reasonings.push(part.text);
		if (part.type === "tool-call") {
			tools.set(part.id, {
				args: formatToolArgs(part),
				ended: part.status === "done" || part.status === "failed",
				name: part.name,
				result: formatToolResult(part.result),
				resultEmitted: false,
			});
		}
	}
	const text = trailing?.type === "text" ? stripDeliveredPreview(trailing.text, delivered) : "";
	const phase = harnessTurnPhase(turn);
	return {
		messageId: liveMessageId(turn),
		phaseKey: JSON.stringify({
			failure: turn.error,
			phase,
			settled: !isWorking(turn),
			startedAtMs: turn.startedAtMs,
		}),
		reasonings,
		runId: liveRunId(turn),
		structure: structureOf(turn.parts),
		text,
		tools,
		working: isWorking(turn),
	};
}

function phaseContent(turn: HarnessLiveTurn): Record<string, unknown> {
	const working = isWorking(turn);
	return {
		...(turn.error === undefined ? {} : { failure: turn.error }),
		phase: harnessTurnPhase(turn),
		settled: !working,
		startedAtMs: turn.startedAtMs,
		status: working ? "running" : turn.error === undefined ? "completed" : "failed",
	};
}

/**
 * A TanStack AI subscribe connection backed by the Tsukaima transcript and the Harness turn
 * mirror.
 *
 * `hydrate` reads the reverse-cursor transcript; `subscribe` translates the Harness turn's
 * `ViewPart[]` into AG-UI chunks and republishes the transcript whenever a durable row lands.
 * That combination keeps `useChat({ connection, live: true })` updating for WebUI turns, IM/QQ
 * turns, and background replies alike.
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
			const turn = connection.getHarnessLiveTurn(threadId);
			const active = turn !== undefined && isWorking(turn) ? turn : undefined;
			const result: ChatHydrationResult = {
				activeRun: active === undefined ? null : { runId: liveRunId(active) },
				interrupts: null,
				// The live overlay only belongs on the newest page; an older page is history.
				messages: mapTimeline({
					...(options?.before === undefined && active !== undefined ? { liveTurn: active } : {}),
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
	let projection: LiveProjection | undefined;
	let lastTurn: HarnessLiveTurn | undefined;
	let failedRunId: string | undefined;
	let latest: { messages: MessageSummary[]; runSegments: RunSegmentSummary[] } = {
		messages: [],
		runSegments: [],
	};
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
	const currentTurn = () => deps.getHarnessLiveTurn(sessionId);
	const delivered = (turn: HarnessLiveTurn | undefined) => deliveredTextsFor(latest.messages, turn);

	const phaseSnapshot = (turn: HarnessLiveTurn): StreamChunk => ({
		activityType: TSUKAIMA_ACTIVITY.phase,
		content: phaseContent(turn),
		// Stable per-session id so a phase update replaces the row instead of accumulating.
		messageId: `activity:${sessionId}:phase`,
		type: EventType.ACTIVITY_SNAPSHOT,
	});

	const beginProjection = (shape: LiveShape) => {
		const next: LiveProjection = {
			messageId: shape.messageId,
			phaseKey: "",
			reasonings: [],
			runId: shape.runId,
			structure: "",
			text: "",
			tools: new Map(),
		};
		projection = next;
		push({ runId: shape.runId, threadId: sessionId, type: EventType.RUN_STARTED });
		push({
			messageId: shape.messageId,
			role: "assistant",
			type: EventType.TEXT_MESSAGE_START,
		});
		return next;
	};

	const emitPhase = (turn: HarnessLiveTurn, shape: LiveShape) => {
		if (projection === undefined) return;
		if (projection.phaseKey === shape.phaseKey) return;
		projection.phaseKey = shape.phaseKey;
		push(phaseSnapshot(turn));
	};

	const emitReasoning = (index: number, text: string) => {
		if (projection === undefined) return;
		const previous = projection.reasonings[index] ?? "";
		if (!isPrefix(previous, text)) return false;
		if (text.length === previous.length) return true;
		const messageId = `${projection.messageId}:thinking:${index}`;
		if (previous.length === 0) {
			push({ messageId, type: EventType.REASONING_START });
			push({ messageId, role: "reasoning", type: EventType.REASONING_MESSAGE_START });
		}
		push({
			delta: text.slice(previous.length),
			messageId,
			type: EventType.REASONING_MESSAGE_CONTENT,
		});
		projection.reasonings[index] = text;
		return true;
	};

	const emitTools = (shape: LiveShape) => {
		if (projection === undefined) return false;
		for (const [id, next] of shape.tools) {
			let state = projection.tools.get(id);
			if (state === undefined) {
				state = { args: "", ended: false, name: next.name, result: "", resultEmitted: false };
				projection.tools.set(id, state);
				push({
					parentMessageId: projection.messageId,
					toolCallId: id,
					toolCallName: next.name,
					type: EventType.TOOL_CALL_START,
				});
			}
			if (!isPrefix(state.args, next.args)) return false;
			if (next.args.length > state.args.length) {
				push({
					delta: next.args.slice(state.args.length),
					toolCallId: id,
					type: EventType.TOOL_CALL_ARGS,
				});
				state.args = next.args;
			}
			if (next.ended && !state.ended) {
				state.ended = true;
				push({ toolCallId: id, type: EventType.TOOL_CALL_END });
			}
			if (next.ended && !state.resultEmitted) {
				state.resultEmitted = true;
				push({
					content: next.result,
					messageId: projection.messageId,
					toolCallId: id,
					type: EventType.TOOL_CALL_RESULT,
				});
			}
		}
		return true;
	};

	const emitText = (shape: LiveShape) => {
		if (projection === undefined) return false;
		if (!isPrefix(projection.text, shape.text)) return false;
		if (shape.text.length > projection.text.length) {
			push({
				delta: shape.text.slice(projection.text.length),
				messageId: projection.messageId,
				type: EventType.TEXT_MESSAGE_CONTENT,
			});
			projection.text = shape.text;
		}
		return true;
	};

	const syncProjection = (turn: HarnessLiveTurn, shape: LiveShape) => {
		const current = projection ?? beginProjection(shape);
		const syncedTools = new Map<string, ToolStreamState>();
		for (const [id, tool] of shape.tools) {
			syncedTools.set(id, {
				args: tool.args,
				ended: tool.ended,
				name: tool.name,
				result: tool.result,
				resultEmitted: tool.ended,
			});
		}
		projection = {
			messageId: shape.messageId,
			phaseKey: current.phaseKey,
			reasonings: [...shape.reasonings],
			runId: shape.runId,
			structure: shape.structure,
			text: shape.text,
			tools: syncedTools,
		};
		emitPhase(turn, shape);
	};

	const snapshot = (turn: HarnessLiveTurn | undefined) => {
		push(
			snapshotChunk(
				mapTimeline({
					...(turn === undefined ? {} : { liveTurn: turn }),
					messages: latest.messages,
					runSegments: latest.runSegments,
				}),
			),
		);
	};

	const finish = (turn: HarnessLiveTurn | undefined) => {
		if (projection === undefined) return;
		push({ messageId: projection.messageId, type: EventType.TEXT_MESSAGE_END });
		if (turn?.error !== undefined) {
			push({ message: turn.error, type: EventType.RUN_ERROR });
		} else {
			push({
				runId: projection.runId,
				threadId: sessionId,
				type: EventType.RUN_FINISHED,
			});
		}
		projection = undefined;
		control.awaitingTerminal = false;
	};

	const applyTurn = (turn: HarnessLiveTurn) => {
		const shape = liveShape(turn, delivered(turn));
		if (turn.error !== undefined) {
			if (projection !== undefined && projection.runId === shape.runId) {
				const current = projection;
				const needsReplay =
					current.structure !== shape.structure ||
					!isPrefix(current.text, shape.text) ||
					current.reasonings.length !== shape.reasonings.length ||
					shape.reasonings.some((text, index) => !isPrefix(current.reasonings[index] ?? "", text));
				if (needsReplay) {
					snapshot(turn);
					syncProjection(turn, shape);
				} else {
					shape.reasonings.forEach((text, index) => {
						emitReasoning(index, text);
					});
					emitTools(shape);
					emitText(shape);
					emitPhase(turn, shape);
				}
				if (failedRunId !== shape.runId) {
					failedRunId = shape.runId;
					finish(turn);
				}
				return;
			}
			if (failedRunId !== shape.runId && control.awaitingTerminal) {
				failedRunId = shape.runId;
				push({ message: turn.error, type: EventType.RUN_ERROR });
				control.awaitingTerminal = false;
			}
			return;
		}
		if (!shape.working) {
			// Settled, but the transcript has not replaced the live row yet. Keep the last
			// projection visible and let the transcript event finish the run.
			if (projection !== undefined && projection.runId === shape.runId) {
				shape.reasonings.forEach((text, index) => {
					emitReasoning(index, text);
				});
				emitTools(shape);
				emitText(shape);
				emitPhase(turn, shape);
			}
			return;
		}
		failedRunId = undefined;
		if (projection === undefined || projection.runId !== shape.runId) {
			const next = beginProjection(shape);
			emitPhase(turn, shape);
			shape.reasonings.forEach((text, index) => {
				emitReasoning(index, text);
			});
			emitTools(shape);
			emitText(shape);
			next.structure = shape.structure;
			return;
		}
		const current = projection;
		const structural =
			current.structure !== shape.structure ||
			current.reasonings.length !== shape.reasonings.length ||
			shape.reasonings.some((text, index) => !isPrefix(current.reasonings[index] ?? "", text)) ||
			!isPrefix(current.text, shape.text) ||
			[...shape.tools].some(
				([id, next]) => !isPrefix(current.tools.get(id)?.args ?? "", next.args),
			);
		if (structural) {
			snapshot(turn);
			syncProjection(turn, shape);
			return;
		}
		shape.reasonings.forEach((text, index) => {
			emitReasoning(index, text);
		});
		emitTools(shape);
		emitText(shape);
		emitPhase(turn, shape);
	};

	const onTurnChange = () => {
		const turn = currentTurn();
		if (turn === lastTurn) return;
		lastTurn = turn;
		chain = chain
			.then(async () => {
				if (turn === undefined) {
					if (projection !== undefined) finish(lastTurn);
					return;
				}
				applyTurn(turn);
			})
			.catch(() => {
				// A translation failure must not tear down the shared subscription.
			});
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

	const onTranscript = (event: SessionStreamEvent) => {
		chain = chain
			.then(async () => {
				if (!(await refreshTranscript())) return;
				const turn = currentTurn();
				const active = turn !== undefined && isWorking(turn) ? turn : undefined;
				snapshot(active);
				if (active !== undefined) {
					syncProjection(active, liveShape(active, delivered(active)));
					return;
				}
				if (projection !== undefined) {
					finish(undefined);
					return;
				}
				// The durable transcript says the run is over. Finish the stream even when this
				// browser never saw a settled turn, so a steer/IM turn cannot leave the
				// processor generating forever.
				if (
					control.awaitingTerminal &&
					(event.reason === "run.settled" || event.reason === "after.reply")
				) {
					control.awaitingTerminal = false;
					const runId = `tsukaima:${sessionId}:send`;
					push({ runId, threadId: sessionId, type: EventType.RUN_STARTED });
					push({ runId, threadId: sessionId, type: EventType.RUN_FINISHED });
				}
			})
			.catch(() => {
				// Snapshot refresh is best-effort; the next event converges.
			});
	};

	const unsubscribeTurns = deps.subscribeHarnessLiveTurns(onTurnChange);
	const unsubscribeTranscript = deps.subscribeSessionStream(sessionId, onTranscript);
	const onAbort = () => {
		closed = true;
		notify();
	};
	abortSignal?.addEventListener("abort", onAbort, { once: true });

	const initialTurn = currentTurn();
	lastTurn = initialTurn;
	if (initialTurn !== undefined && isWorking(initialTurn)) {
		await refreshTranscript();
		snapshot(initialTurn);
		syncProjection(initialTurn, liveShape(initialTurn, delivered(initialTurn)));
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
		unsubscribeTurns();
		unsubscribeTranscript();
	}
}
