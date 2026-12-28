import { z } from "zod";
import {
	goalStatusSchema,
	liveAgentTaskUpdatedEventSchema,
	liveEventSchema,
	liveQueueChangedEventSchema,
	liveScheduleChangedEventSchema,
	liveSessionBaselineEventSchema,
	liveToolsChangedEventSchema,
	liveWorkspaceStatusEventSchema,
	type LiveEvent,
	type LiveRunState,
} from "@tsukaima/contracts";
import type { LiveRunSnapshot } from "@tsukaima/core";
import type { TsukaimaLifecycle } from "../lifecycle.ts";
import { encodeSseEvent, type LogBuffer, type Logger } from "../logging.ts";
import type { AuthService } from "./auth.ts";
import type { HookBus } from "./hook-bus.ts";

export const DEFAULT_EVENT_HEARTBEAT_MS = 15_000;

/** Bound queued frames so a browser that stops reading cannot grow server memory without limit. */
const MAX_QUEUED_FRAMES = 128;

export interface EventStreamOptions {
	readonly heartbeatMs?: number;
	readonly logger?: Logger;
}

const messageReceivedHookSchema = z.object({
	channelId: z.string().min(1),
	chatObjectId: z.string().min(1),
	envelope: z.object({ id: z.string().min(1) }),
	sessionId: z.string().min(1),
});

const activityHookSchema = z.object({
	activityId: z.string().min(1),
	conversationId: z.string().min(1),
	envelopeCount: z.number().int().nonnegative(),
});

const replyHookSchema = z.object({
	channelId: z.string().min(1).nullable(),
	chatObjectId: z.string().min(1),
	entryId: z.string().min(1),
	sessionId: z.string().min(1),
	text: z.string(),
});

const afterReplyHookSchema = replyHookSchema.extend({
	deliveryStatus: z.enum(["sent", "failed", "uncertain", "pending", "received", "accepted"]),
});

const goalUpdatedHookSchema = z.object({
	goal: z.object({
		id: z.string().min(1),
		sessionId: z.string().min(1),
		stage: z.string(),
		status: goalStatusSchema,
	}),
});

function heartbeatInterval(options: EventStreamOptions | undefined): number {
	if (options?.heartbeatMs === undefined) return DEFAULT_EVENT_HEARTBEAT_MS;
	return Math.max(10, Math.floor(options.heartbeatMs));
}

function timestamp(): string {
	return new Date().toISOString();
}

function unauthorized(): Response {
	return new Response(
		JSON.stringify({ code: "UNAUTHENTICATED", message: "Admin sign-in required" }),
		{
			headers: {
				"cache-control": "no-store",
				"content-type": "application/json; charset=utf-8",
			},
			status: 401,
		},
	);
}

/**
 * EventSource cannot attach an Authorization header, so browser sessions authenticate through
 * the same HttpOnly cookie as oRPC. A stream is never opened for an anonymous caller.
 */
export async function eventAuthResponse(
	auth: AuthService,
	request: Request,
): Promise<Response | undefined> {
	try {
		const session = await auth.getSession(request.headers);
		if (session !== undefined) return undefined;
	} catch {
		// Authentication failures fail closed.
	}
	return unauthorized();
}

function createSseResponse(
	request: Request,
	setup: (send: (event: string, data: unknown) => void) => () => void,
): Response {
	const encoder = new TextEncoder();
	let cleanup: (() => void) | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			let dispose: (() => void) | undefined;
			const close = () => {
				if (closed) return;
				closed = true;
				dispose?.();
				request.signal.removeEventListener("abort", close);
				try {
					controller.close();
				} catch {}
			};
			const send = (event: string, data: unknown) => {
				if (closed) return;
				const desiredSize = controller.desiredSize;
				if (desiredSize !== null && desiredSize < -MAX_QUEUED_FRAMES) {
					close();
					return;
				}
				try {
					controller.enqueue(encoder.encode(encodeSseEvent(event, data)));
				} catch {
					close();
				}
			};
			const currentDispose = setup(send);
			if (closed) currentDispose();
			else dispose = currentDispose;
			cleanup = close;
			if (request.signal.aborted) {
				close();
				return;
			}
			request.signal.addEventListener("abort", close, { once: true });
		},
		cancel() {
			cleanup?.();
		},
	});
	return new Response(body, {
		headers: {
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"content-type": "text/event-stream; charset=utf-8",
			"x-accel-buffering": "no",
		},
	});
}

export function createLogEventStream(
	logs: LogBuffer,
	request: Request,
	options?: EventStreamOptions,
): Response {
	const intervalMs = heartbeatInterval(options);
	return createSseResponse(request, (send) => {
		const unsubscribe = logs.subscribe((entry) => send("log", entry));
		const heartbeat = setInterval(() => send("heartbeat", {}), intervalMs);
		heartbeat.unref?.();
		send("snapshot", logs.snapshot());
		return () => {
			unsubscribe();
			clearInterval(heartbeat);
		};
	});
}

function snapshotToLiveRunState(sessionId: string, snapshot: LiveRunSnapshot): LiveRunState {
	return {
		...(snapshot.attempt === undefined ? {} : { attempt: snapshot.attempt }),
		...(snapshot.draftTools.length === 0
			? {}
			: {
					draftTools: snapshot.draftTools.map((draft) => ({
						...(draft.argumentsText === undefined ? {} : { argumentsText: draft.argumentsText }),
						callId: draft.callId,
						toolName: draft.toolName,
					})),
				}),
		...(snapshot.failure === undefined ? {} : { failure: snapshot.failure }),
		...(snapshot.model === undefined ? {} : { model: snapshot.model }),
		...(snapshot.partialText === undefined ? {} : { partialText: snapshot.partialText }),
		...(snapshot.partialThinking === undefined
			? {}
			: { partialThinking: snapshot.partialThinking }),
		...(snapshot.retry === undefined ? {} : { retry: snapshot.retry }),
		...(snapshot.rounds === undefined ? {} : { rounds: [...snapshot.rounds] }),
		...(snapshot.runId === undefined ? {} : { runId: snapshot.runId }),
		sessionId,
		settled: snapshot.settled,
		startedAtMs: snapshot.startedAtMs,
		...(snapshot.stepCount === undefined ? {} : { stepCount: snapshot.stepCount }),
		tools: snapshot.tools.map((tool) => ({
			...(tool.argumentsText === undefined ? {} : { argumentsText: tool.argumentsText }),
			callId: tool.callId,
			...(tool.isError === undefined ? {} : { isError: tool.isError }),
			...(tool.output === undefined ? {} : { output: tool.output }),
			status: tool.status,
			toolName: tool.toolName,
		})),
		turns: snapshot.turns,
	};
}

function publish(
	send: (event: string, data: unknown) => void,
	logger: Logger | undefined,
	event: LiveEvent,
): void {
	const parsed = liveEventSchema.safeParse(event);
	if (!parsed.success) {
		logger?.warn("dropped invalid live event", { type: event.type });
		return;
	}
	send(parsed.data.type, parsed.data);
}

export function createLiveEventStream(
	lifecycle: TsukaimaLifecycle,
	request: Request,
	options?: EventStreamOptions,
): Response {
	const intervalMs = heartbeatInterval(options);
	const logger = options?.logger?.child("tsukaima::server::events");
	return createSseResponse(request, (send) => {
		const hooks: HookBus = lifecycle.hooks;
		const activeRunKeys = new Map<string, string>();
		const disposers = [
			lifecycle.pluginStatuses.subscribe((pluginId, status) => {
				publish(send, logger, {
					pluginId,
					status,
					timestamp: timestamp(),
					type: "plugin.status",
				});
			}),
			hooks.on("agent.activity", (payload) => {
				if (typeof payload !== "object" || payload === null) return;
				const candidate = payload as Partial<LiveRunSnapshot>;
				if (
					typeof candidate.conversationId !== "string" ||
					typeof candidate.settled !== "boolean" ||
					typeof candidate.startedAtMs !== "number" ||
					!Array.isArray(candidate.tools) ||
					typeof candidate.turns !== "number"
				) {
					return;
				}
				const snapshot = candidate as LiveRunSnapshot;
				const sessionId =
					lifecycle.sessionIdForDurableConversation(snapshot.conversationId) ??
					snapshot.conversationId;
				const runKey = snapshot.runId ?? "";
				const prevKey = activeRunKeys.get(sessionId);
				if (!snapshot.settled) {
					if (prevKey === runKey) return;
					activeRunKeys.set(sessionId, runKey);
					publish(send, logger, {
						run: snapshotToLiveRunState(sessionId, snapshot),
						sessionId,
						timestamp: timestamp(),
						type: "run.state",
					});
					return;
				}
				if (prevKey === undefined && snapshot.failure === undefined) return;
				activeRunKeys.delete(sessionId);
				publish(send, logger, {
					run: snapshotToLiveRunState(sessionId, snapshot),
					sessionId,
					timestamp: timestamp(),
					type: "run.state",
				});
			}),
			hooks.on("message.received", (payload) => {
				const parsed = messageReceivedHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid message.received hook payload");
					return;
				}
				publish(send, logger, {
					channelId: parsed.data.channelId,
					chatObjectId: parsed.data.chatObjectId,
					messageId: parsed.data.envelope.id,
					sessionId: parsed.data.sessionId,
					timestamp: timestamp(),
					type: "message.received",
				});
			}),
			hooks.on("activity.opened", (payload) => {
				const parsed = activityHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid activity.opened hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "activity.opened",
				});
			}),
			hooks.on("activity.closed", (payload) => {
				const parsed = activityHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid activity.closed hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "activity.closed",
				});
			}),
			hooks.on("schedule.changed", (payload) => {
				const parsed = liveScheduleChangedEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid schedule.changed hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "schedule.changed",
				});
			}),
			hooks.on("workspace.status", (payload) => {
				const parsed = liveWorkspaceStatusEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid workspace.status hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "workspace.status",
				});
			}),
			hooks.on("tool.compression.alert", (payload) => {
				const parsed = liveToolsChangedEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid tool.compression.alert hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "tools.changed",
				});
			}),
			hooks.on("session.baseline", (payload) => {
				const parsed = liveSessionBaselineEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid session.baseline hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "session.baseline",
				});
			}),
			hooks.on("before.reply", (payload) => {
				const parsed = replyHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid before.reply hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "before.reply",
				});
			}),
			hooks.on("after.reply", (payload) => {
				const parsed = afterReplyHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid after.reply hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "after.reply",
				});
			}),
			hooks.on("goal.updated", (payload) => {
				const parsed = goalUpdatedHookSchema.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid goal.updated hook payload");
					return;
				}
				const { goal } = parsed.data;
				publish(send, logger, {
					goalId: goal.id,
					sessionId: goal.sessionId,
					stage: goal.stage,
					status: goal.status,
					timestamp: timestamp(),
					type: "goal.updated",
				});
			}),
			hooks.on("agent_task.updated", (payload) => {
				const parsed = liveAgentTaskUpdatedEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid agent_task.updated hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "agent_task.updated",
				});
			}),
			hooks.on("inbox.changed", (payload) => {
				const rawTimestamp =
					typeof payload === "object" && payload !== null
						? (payload as { readonly timestamp?: unknown }).timestamp
						: undefined;
				publish(send, logger, {
					timestamp: typeof rawTimestamp === "string" ? rawTimestamp : timestamp(),
					type: "inbox.changed",
				});
			}),
			hooks.on("queue.changed", (payload) => {
				const parsed = liveQueueChangedEventSchema
					.omit({ timestamp: true, type: true })
					.safeParse(payload);
				if (!parsed.success) {
					logger?.warn("dropped invalid queue.changed hook payload");
					return;
				}
				publish(send, logger, {
					...parsed.data,
					timestamp: timestamp(),
					type: "queue.changed",
				});
			}),
		];
		const heartbeat = setInterval(() => {
			publish(send, logger, { timestamp: timestamp(), type: "heartbeat" });
		}, intervalMs);
		heartbeat.unref?.();
		const state = lifecycle.state;
		publish(send, logger, {
			lifecycle: {
				stage: state.stage,
				startedAtMs: state.startedAtMs,
				state: state.state,
				...(state.reason === undefined ? {} : { reason: state.reason }),
			},
			processedMessages: lifecycle.processedMessageCount,
			timestamp: timestamp(),
			type: "snapshot",
		});
		for (const [pluginId, status] of lifecycle.pluginStatuses.list()) {
			publish(send, logger, {
				pluginId,
				status,
				timestamp: timestamp(),
				type: "plugin.status",
			});
		}
		// Hydrate-on-Connect: immediately push any in-flight runs from memory on the first burst.
		for (const activeRun of lifecycle.conversationHost?.listActiveRunSnapshots() ?? []) {
			const sessionId =
				lifecycle.sessionIdForDurableConversation(activeRun.conversationId) ??
				activeRun.conversationId;
			if (!activeRun.settled) activeRunKeys.set(sessionId, activeRun.runId ?? "");
			publish(send, logger, {
				run: snapshotToLiveRunState(sessionId, activeRun),
				sessionId,
				timestamp: timestamp(),
				type: "run.state",
			});
		}
		for (const activeTask of lifecycle.agentTasks?.listActiveTaskSummaries() ?? []) {
			publish(send, logger, {
				sessionId: activeTask.ownerSessionId,
				task: activeTask,
				timestamp: timestamp(),
				type: "agent_task.updated",
			});
		}
		return () => {
			for (const dispose of disposers) dispose();
			clearInterval(heartbeat);
		};
	});
}
