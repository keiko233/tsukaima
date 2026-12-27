import type { AnyTool } from "@tanstack/ai";
import type { GoalRecord } from "@tsukaima/contracts";
import type {
	PluginLiveCancelInteractionRequest,
	PluginLiveCreateInteractionRequest,
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveServerSocketCloseEvent,
	PluginLiveServerSocketData,
	PluginLiveServerWebSocket,
	PluginModelInfo,
} from "@tsukaima/sdk";
import { z } from "zod";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_DUPLEX_MODEL,
} from "../src/services/ai-provider-live-gemini.ts";
import type { ResolvedModelRole } from "../src/services/model-role-routing.ts";
import type { RealtimeSessionModelBroker } from "../src/services/realtime/realtime-session-core.ts";
import type { RealtimeWsBridgeScheduler } from "../src/services/realtime/realtime-ws-bridge.ts";

export type TestDict = Record<string, unknown>;

export interface FakeSocket extends PluginLiveServerWebSocket {
	readonly closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[];
	readonly sent: PluginLiveServerSocketData[];
	emitClose(code: number, reason: string): void;
	emitError(error: Error): void;
	emitMessage(payload: unknown): void;
}

export function createFakeScheduler() {
	const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
	const timeouts = new Map<number, { callback: () => void; delayMs: number }>();
	let nextId = 0;
	const scheduler: RealtimeWsBridgeScheduler = {
		clearInterval(handle) {
			intervals.delete(handle as number);
		},
		clearTimeout(handle) {
			timeouts.delete(handle as number);
		},
		setInterval(callback, intervalMs) {
			nextId += 1;
			intervals.set(nextId, { callback, intervalMs });
			return nextId;
		},
		setTimeout(callback, delayMs) {
			nextId += 1;
			timeouts.set(nextId, { callback, delayMs });
			return nextId;
		},
	};
	return {
		intervals,
		runTimeouts() {
			for (const handle of timeouts.keys()) {
				const entry = timeouts.get(handle);
				if (entry === undefined) continue;
				timeouts.delete(handle);
				entry.callback();
			}
		},
		scheduler,
		tick(count = 1) {
			for (let i = 0; i < count; i += 1) {
				for (const entry of intervals.values()) entry.callback();
			}
		},
		timeouts,
	};
}

export function createFakeSocket(request: PluginLiveOpenServerWebSocketRequest): FakeSocket {
	const closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[] =
		[];
	const sent: PluginLiveServerSocketData[] = [];
	return {
		closeCalls,
		sent,
		close(code, reason) {
			closeCalls.push({ code, reason });
		},
		emitClose(code, reason) {
			request.onClose?.({ code, reason } satisfies PluginLiveServerSocketCloseEvent);
		},
		emitError(error) {
			request.onError?.(error);
		},
		emitMessage(payload) {
			request.onMessage(JSON.stringify(payload));
		},
		send(data) {
			sent.push(data);
		},
	};
}

export function sentMessages(socket: FakeSocket): TestDict[] {
	return socket.sent.map((item) => JSON.parse(String(item)) as TestDict);
}

export async function flushMicrotasks(rounds = 14): Promise<void> {
	for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

export function makeGoal(overrides: Partial<GoalRecord> = {}): GoalRecord {
	const now = new Date("2026-12-28T00:00:00.000Z").toISOString();
	return {
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		authChain: null,
		budget: {
			maxActions: 10,
			maxConsecutiveFailures: 3,
			maxCostUsd: 1,
			maxIdleMs: 60_000,
			maxModelTurns: 10,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		checkpoint: {
			consecutiveFailures: 0,
			frameUnavailableStreak: 0,
			lastReason: null,
			lastSummary: null,
			sideEffectPending: false,
			updatedAt: now,
		},
		constraints: [],
		createdAt: now,
		durableConversationId: "goal-conv-pr1-synthetic",
		id: "goal-pr1-synthetic",
		nextRunAt: null,
		objective: "Verify synthetic live device goal",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Admin",
			ownerIsAdmin: true,
			ownerPlatformId: "admin-1",
			ownerUserId: "user-admin-1",
		},
		parentChatObjectId: null,
		parentSessionId: null,
		recovery: {
			attempts: 0,
			enabled: false,
			lastErrorCode: null,
			maxAttempts: 3,
			windowStartedAt: null,
		},
		stage: "operating",
		status: "running",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: "linux:synthetic",
		title: "Synthetic CU4 PR1 goal",
		updatedAt: now,
		usage: { actions: 0, costUsd: 0, modelTurns: 0, wallTimeMs: 0 },
		version: 1,
		...overrides,
	} as unknown as GoalRecord;
}

export function makeResolved(
	modelId = GEMINI_LIVE_DUPLEX_MODEL,
	providerId = "gemini",
): ResolvedModelRole {
	return { source: "policy", target: { modelId, providerId } };
}

export function makeModelInfo(id: string, providerId = "gemini"): PluginModelInfo {
	return { capabilities: ["audio.live_interactive"], id, providerId };
}

export function makeTool(name: string, execute: (args: unknown) => Promise<unknown>): AnyTool {
	return {
		description: `Synthetic ${name}`,
		execute,
		inputSchema: z.object({ action: z.string().optional() }),
		name,
	} as unknown as AnyTool;
}

export function makeBrokerFixture(options?: {
	readonly models?: readonly PluginModelInfo[];
	readonly onOpen?: (attempt: number, req: PluginLiveOpenServerWebSocketRequest) => FakeSocket;
}) {
	const createRequests: PluginLiveCreateInteractionRequest[] = [];
	const cancelRequests: PluginLiveCancelInteractionRequest[] = [];
	const openRequests: PluginLiveOpenServerWebSocketRequest[] = [];
	const sockets: FakeSocket[] = [];
	let seq = 0;
	let openSeq = 0;
	const broker: RealtimeSessionModelBroker = {
		async cancelLiveInteraction(req) {
			cancelRequests.push(req);
			return { cancelled: true, fallbackUsed: false };
		},
		async createLiveInteraction(req) {
			createRequests.push(req);
			seq += 1;
			const isLive1 = req.modelId === GEMINI_LIVE_1_MODEL;
			return {
				capabilities: {
					emitsOutputInterrupted: isLive1,
					supportsDiscreteTextInput: isLive1,
					supportsFullDuplex: !isLive1,
				},
				interactionId: `int-pr1-${seq}`,
				modelId: req.modelId ?? GEMINI_LIVE_DUPLEX_MODEL,
				providerId: req.providerId ?? "gemini",
			};
		},
		async listModels() {
			return options?.models ?? [];
		},
		async mintLiveEphemeralToken() {
			throw new Error("not used");
		},
		async openLiveServerWebSocket(req) {
			openRequests.push(req);
			openSeq += 1;
			const socket = options?.onOpen ? options.onOpen(openSeq, req) : createFakeSocket(req);
			sockets.push(socket);
			return socket;
		},
		async revokeLiveEphemeralToken() {
			throw new Error("not used");
		},
	};
	return { broker, cancelRequests, createRequests, openRequests, sockets };
}
