import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	deviceObservationResultSchema,
	type DeviceObservationResult,
	type DeviceTargetFenceState,
	type FastPathObserveRequest,
	type RealtimeSessionCreateParams,
	type RealtimeSessionTicket,
} from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	MODEL_CAPABILITIES,
	pluginManifestSchema,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
	type PluginLiveSessionProvider,
	type PluginModelProvider,
	type TsukaimaPlugin,
} from "@tsukaima/sdk";
import { createRpcHandler } from "../src/app.ts";
import {
	createRealtimeRoutesPlugin,
	type RealtimeRouteAuthPort,
} from "../src/http/realtime-routes.ts";
import { createGoalSessionAuthHandler } from "../src/lifecycle/goal-shell-guard.ts";
import {
	createLifecycleRealtimeCoordinator,
	type RealtimeCoordinatorScheduler,
} from "../src/lifecycle/realtime-coordinator.ts";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { createLogger } from "../src/logging.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import { DeviceGoalAdapter } from "../src/services/goals/device-goal-adapter.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";
import {
	REALTIME_REAPER_INTERVAL_MS,
	REALTIME_ZOMBIE_TIMEOUT_MS,
} from "../src/services/realtime/realtime-liveness.ts";
import type { RealtimeSessionModelBroker } from "../src/services/realtime/realtime-session-core.ts";

export const START_MS = 1_780_000_000_000;
export const TARGET_ID = "linux:synthetic:target";
export const TRUSTED_ORIGIN = "http://127.0.0.1:7421";
export const UNTRUSTED_ORIGIN = "https://attacker.invalid";
export const COOKIE = "synthetic-admin-boundary=1";
export const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0x10, 0x20, 0x30]);
export const FENCE_NONCE = "0123456789abcdef";
export const OUTPUT_FRAME = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 2,
	transformRot: 0,
} as const;

interface Cleanup {
	(): Promise<void>;
}

const cleanups: Cleanup[] = [];

export function registerBoundaryCleanup(cleanup: Cleanup): void {
	cleanups.push(cleanup);
}

export async function cleanupRealtimeBoundaryResources(): Promise<void> {
	const tasks = cleanups.splice(0);
	for (let index = tasks.length - 1; index >= 0; index -= 1) {
		await tasks[index]!().catch(() => undefined);
	}
}

export interface DeviceCalls {
	readonly dispatch: Array<{ readonly chunk: unknown; readonly targetId: string }>;
	readonly fence: number;
	readonly observe: FastPathObserveRequest[];
}

export function createFakeDevice(now: () => number) {
	let risky = false;
	let frameSeq = 0;
	let privacyBlockedReason: string | undefined;
	const calls: DeviceCalls = { dispatch: [], fence: 0, observe: [] };

	async function invoke(method: string, input: unknown): Promise<unknown> {
		if (method === DEVICE_FENCE_STATE_RPC) {
			(calls as { fence: number }).fence += 1;
			return fenceState();
		}
		if (method === DEVICE_FAST_PATH_OBSERVE_RPC) {
			calls.observe.push(input as FastPathObserveRequest);
			frameSeq += 1;
			return observation(frameSeq, now(), risky, privacyBlockedReason);
		}
		if (method === DEVICE_DISPATCH_ACTION_CHUNK_RPC) {
			const parsed = input as { readonly chunk: unknown; readonly targetId: string };
			calls.dispatch.push({ chunk: parsed.chunk, targetId: parsed.targetId });
			return {
				completedSteps: 1,
				ok: true,
				targetId: parsed.targetId,
				totalSteps: 1,
			};
		}
		throw new Error(`Unexpected device RPC: ${method}`);
	}

	return {
		calls,
		invoke,
		setPrivacyBlocked: (reason: string | undefined) => {
			privacyBlockedReason = reason;
		},
		setRisky: (next: boolean) => {
			risky = next;
		},
	};
}

export function fenceState(): DeviceTargetFenceState {
	return {
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		agentBootNonce: FENCE_NONCE,
		allocatedRunnerRunEpoch: 4,
		devicePreemptSeq: 1,
		platform: "linux",
		resolution: { height: 720, width: 1_280 },
		supported: true,
		topologyVersion: 2,
		tskbExtFenceV1: false,
	};
}

export function observation(
	frameSeq: number,
	capturedAtMs: number,
	risky: boolean,
	privacyBlockedReason: string | undefined,
): DeviceObservationResult {
	return deviceObservationResultSchema.parse({
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		candidates: [
			{
				bbox10k: [100, 200, 300, 400],
				id: "e001",
				label: "Synthetic Button",
				outputId: "output-1",
				patchDhash64: "abcdef0123456789",
				role: "button",
				source: "atspi",
				suspectRiskTags: risky ? ["destructive_verb"] : [],
			},
		],
		capturedAtMs,
		frame: {
			base64Data: Buffer.from(IMAGE_BYTES).toString("base64"),
			height: 720,
			mimeType: "image/jpeg",
			width: 1_280,
		},
		frameSeq,
		outputFrame: OUTPUT_FRAME,
		...(privacyBlockedReason === undefined ? {} : { privacyBlockedReason }),
		resolution: { height: 720, width: 1_280 },
		targetId: TARGET_ID,
	});
}

export interface LiveBrokerCalls {
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
}

export function createFakeLiveSession(now: () => number) {
	const calls: LiveBrokerCalls = { cancel: [], create: [], mint: [], revoke: [] };
	let mintCount = 0;
	const liveSession: PluginLiveSessionProvider = {
		async cancelLiveInteraction(request) {
			calls.cancel.push(request);
			return { cancelled: true, fallbackUsed: false };
		},
		async createLiveInteraction(request) {
			calls.create.push(request);
			return {
				capabilities: {
					emitsOutputInterrupted: false,
					supportsDiscreteTextInput: false,
					supportsFullDuplex: true,
				},
				interactionId: `interaction-boundary-${calls.create.length}`,
				modelId: request.modelId ?? "gemini-live-duplex-1",
				providerId: request.providerId ?? "synthetic-live",
			};
		},
		async mintLiveEphemeralToken(request) {
			calls.mint.push(request);
			mintCount += 1;
			return {
				authToken: `auth_tokens/${mintCount.toString(16).padStart(64, "0")}`,
				expiresAt: new Date(now() + 1_200_000).toISOString(),
			};
		},
		async openLiveServerWebSocket() {
			throw new Error("server_ws transport is not used by boundary tests");
		},
		async revokeLiveEphemeralToken(request) {
			calls.revoke.push(request);
			return { revoked: true };
		},
	};
	return { calls, liveSession };
}

export function createModelProvider(liveSession: PluginLiveSessionProvider): PluginModelProvider {
	return {
		createPort: () => ({
			modelId: "gemini-live-duplex-1",
			models: {},
			providerId: "synthetic-live",
		}),
		id: "synthetic-live",
		isConfigured: () => true,
		listModels: () => [
			{
				capabilities: [MODEL_CAPABILITIES.liveInteractive, MODEL_CAPABILITIES.liveDuplex],
				id: "gemini-live-duplex-1",
			},
		],
		liveSession,
	};
}

export class FakeScheduler implements RealtimeCoordinatorScheduler {
	readonly intervals = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	readonly timeouts = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	#next = 0;

	clearInterval(handle: unknown): void {
		this.intervals.delete(handle as number);
	}

	clearTimeout(handle: unknown): void {
		this.timeouts.delete(handle as number);
	}

	setInterval(callback: () => void, ms: number): unknown {
		this.#next += 1;
		this.intervals.set(this.#next, { callback, ms });
		return this.#next;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		this.#next += 1;
		this.timeouts.set(this.#next, { callback, ms });
		return this.#next;
	}

	tickInterval(ms: number): void {
		for (const entry of Array.from(this.intervals.values())) {
			if (entry.ms === ms) entry.callback();
		}
	}
}

export interface WsClient {
	readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
	readonly messages: Array<Record<string, unknown>>;
	readonly ws: WebSocket;
	send(value: unknown): void;
	waitFor(
		predicate: (event: Record<string, unknown>) => boolean,
		timeoutMs?: number,
	): Promise<Record<string, unknown>>;
}

export function openControlSocket(
	baseWs: string,
	ticket: RealtimeSessionTicket,
	headers: Record<string, string>,
): Promise<WsClient> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(
			`${baseWs}${ticket.controlWsPath}?realtimeSessionId=${ticket.realtimeSessionId}`,
			{ headers },
		);
		const messages: Array<Record<string, unknown>> = [];
		const waiters: Array<{
			readonly predicate: (event: Record<string, unknown>) => boolean;
			readonly resolve: (event: Record<string, unknown>) => void;
		}> = [];
		let opened = false;
		ws.addEventListener("message", (event) => {
			const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
			messages.push(parsed);
			for (let index = waiters.length - 1; index >= 0; index -= 1) {
				const waiter = waiters[index]!;
				if (waiter.predicate(parsed)) {
					waiters.splice(index, 1);
					waiter.resolve(parsed);
				}
			}
		});
		const closed = new Promise<{ readonly code: number; readonly reason: string }>((done) => {
			ws.addEventListener("close", (event) => done({ code: event.code, reason: event.reason }));
		});
		ws.addEventListener("open", () => {
			opened = true;
			resolve({
				closed,
				messages,
				waitFor(predicate, timeoutMs = 4_000) {
					const existing = messages.find(predicate);
					if (existing !== undefined) return Promise.resolve(existing);
					return new Promise((res, rej) => {
						const entry = {
							predicate,
							resolve: (event: Record<string, unknown>) => {
								clearTimeout(timer);
								res(event);
							},
						};
						const timer = setTimeout(() => {
							const index = waiters.indexOf(entry);
							if (index >= 0) waiters.splice(index, 1);
							rej(new Error("Timed out waiting for WebSocket event"));
						}, timeoutMs);
						waiters.push(entry);
					});
				},
				send(value) {
					ws.send(JSON.stringify(value));
				},
				ws,
			});
		});
		ws.addEventListener("error", () => {
			if (!opened) reject(new Error("WebSocket failed to open"));
		});
		ws.addEventListener("close", (event) => {
			if (!opened) reject(new Error(`WebSocket closed before open: ${event.code}`));
		});
	});
}

async function createGoalFixture(db: TsukaimaDatabase) {
	const repo = new GoalRepository(() => db);
	const toolAccessUpdates: Array<{
		readonly conversationId: string;
		readonly remove: readonly string[];
	}> = [];
	const host = {
		modelToolNamesNotForSurface: () => [] as readonly string[],
		async updateToolAccess(
			conversationId: string,
			options: { readonly remove: readonly string[] },
		) {
			toolAccessUpdates.push({ conversationId, remove: [...options.remove] });
		},
	};
	const turnAuth = new TurnAuthTracker({
		conversationHost: () => host as never,
		conversationPolicy: () => ({}) as never,
		domainDatabase: () => db,
		pluginHost: () => ({ modelToolNames: () => [] }) as never,
		pluginSettings: () => ({ read: async () => ({}) }) as never,
		promptHooks: () => ({}) as never,
		prompts: () => ({ agentAccess: () => false }) as never,
		replyDispatcher: () => ({ beginTurn: () => {} }) as never,
		runtimeLog: createLogger({ level: "error" }),
		schedules: () => ({}) as never,
		sessionIdForDurableConversation: () => undefined,
	});
	const adapters = new GoalAdapterRegistry();
	adapters.register(new DeviceGoalAdapter(() => undefined));
	const notifier = new GoalNotifier({ repo });
	const runner = new GoalRunner({
		adapters,
		modelPort: {
			async runGoalTurn() {
				return { text: "GOAL_WAIT: synthetic boundary park" };
			},
		},
		notifier,
		repo,
	});
	const service = new GoalService({
		adapters,
		notifier,
		onSessionStarted: createGoalSessionAuthHandler({ turnAuth }),
		repo,
		runner,
	});
	return { repo, service, toolAccessUpdates, turnAuth };
}

export async function createBoundaryHarness() {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-realtime-boundary-"));
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-object-parent-synthetic-boundary",
			kind: "webui",
			platformConversationId: "parent-synthetic-boundary",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-object-parent-synthetic-boundary",
			createdAt: now,
			durableConversationId: "conv-synthetic-boundary",
			id: "conv-synthetic-boundary",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-synthetic-boundary",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	const clock = { current: START_MS };
	const scheduler = new FakeScheduler();
	const device = createFakeDevice(() => clock.current);
	const live = createFakeLiveSession(() => clock.current);
	const broker: RealtimeSessionModelBroker = {
		async cancelLiveInteraction(request) {
			return await live.liveSession.cancelLiveInteraction(request);
		},
		async createLiveInteraction(request) {
			return await live.liveSession.createLiveInteraction(request);
		},
		async listModels() {
			return [
				{
					capabilities: [MODEL_CAPABILITIES.liveInteractive, MODEL_CAPABILITIES.liveDuplex],
					id: "gemini-live-duplex-1",
					providerId: "synthetic-live",
				},
			];
		},
		async mintLiveEphemeralToken(request) {
			return await live.liveSession.mintLiveEphemeralToken(request);
		},
		async openLiveServerWebSocket() {
			throw new Error("server_ws transport is not used by boundary tests");
		},
		async revokeLiveEphemeralToken(request) {
			return await live.liveSession.revokeLiveEphemeralToken(request);
		},
	};
	const goalFixture = await createGoalFixture(db);
	const audits: Array<Record<string, unknown>> = [];
	const runtimeLog = createLogger({
		capacity: 400,
		level: "error",
		sink: () => {},
		target: "tsukaima::test::realtime-boundary",
	});
	let randomCounter = 0;
	const coordinator = createLifecycleRealtimeCoordinator({
		audit: (entry) => {
			audits.push(entry as unknown as Record<string, unknown>);
		},
		broker,
		domainDatabase: () => db,
		goals: () => goalFixture.service,
		invokeRpc: (method, input) => device.invoke(method, input),
		ledger: new ModelUsageLedger(),
		now: () => clock.current,
		randomBytes: (size) => {
			randomCounter += 1;
			return new Uint8Array(size).fill(randomCounter);
		},
		reaperIntervalMs: REALTIME_REAPER_INTERVAL_MS,
		runtimeLog,
		scheduler,
		zombieTimeoutMs: REALTIME_ZOMBIE_TIMEOUT_MS,
	});
	const auth: RealtimeRouteAuthPort = {
		async getSession(headers) {
			return headers.get("cookie") === COOKIE ? { username: "synthetic-admin" } : undefined;
		},
		isTrustedOrigin(origin) {
			return origin === TRUSTED_ORIGIN;
		},
	};
	const rpcHandler = createRpcHandler();
	const app = new Elysia({ name: "tsukaima-realtime-boundary-test" })
		.all(
			"/rpc/*",
			async ({ request }: { readonly request: Request }) => {
				const { matched, response } = await rpcHandler.handle(request, {
					context: {
						auth: auth as never,
						headers: request.headers,
						lifecycle: {
							realtime: coordinator,
							writeAudit: async (entry: unknown) => {
								audits.push(entry as Record<string, unknown>);
							},
						} as never,
					},
					prefix: "/rpc",
				});
				return matched
					? (response ?? new Response("No RPC response", { status: 500 }))
					: new Response("Not found", { status: 404 });
			},
			{ parse: "none" },
		)
		.use(createRealtimeRoutesPlugin({ auth, realtime: coordinator }))
		.listen({ hostname: "127.0.0.1", port: 0 });
	const port = app.server?.port;
	if (port === undefined) throw new Error("expected test listener port");
	const baseHttp = `http://127.0.0.1:${port}`;
	const baseWs = `ws://127.0.0.1:${port}`;

	cleanups.push(async () => {
		app.stop(true);
		await coordinator.shutdown();
		await goalFixture.service.stop();
		db.$client.close();
		await rm(dir, { force: true, recursive: true });
	});

	async function rpc(procedure: string, input: unknown) {
		const response = await fetch(`${baseHttp}/rpc/admin/realtime/${procedure}`, {
			body: JSON.stringify({ json: input }),
			headers: { "content-type": "application/json", cookie: COOKIE },
			method: "POST",
		});
		const raw = (await response.json()) as Record<string, unknown>;
		return {
			body: "json" in raw ? raw.json : raw,
			status: response.status,
		};
	}

	async function createSession(overrides: Partial<RealtimeSessionCreateParams> = {}) {
		const result = await rpc("createSession", {
			conversationId: "conv-synthetic-boundary",
			targetId: TARGET_ID,
			transport: "webrtc",
			...overrides,
		});
		expect(result.status).toBe(200);
		return result.body as RealtimeSessionTicket;
	}

	async function openControl(ticket: RealtimeSessionTicket) {
		const client = await openControlSocket(baseWs, ticket, {
			Cookie: COOKIE,
			Origin: TRUSTED_ORIGIN,
			"Sec-Fetch-Site": "same-origin",
		});
		await client.waitFor((event) => event.type === "realtime.ready");
		cleanups.push(async () => {
			if (
				client.ws.readyState === WebSocket.OPEN ||
				client.ws.readyState === WebSocket.CONNECTING
			) {
				client.ws.close();
			}
		});
		return client;
	}

	return {
		app,
		audits,
		baseHttp,
		baseWs,
		clock,
		coordinator,
		createSession,
		db,
		device,
		goalFixture,
		live,
		openControl,
		rpc,
		scheduler,
	};
}

export function rpcFence(callId: string, referenceFrameSeq?: number) {
	return {
		callId,
		clientBargeInDetected: false,
		clientSpeechEpochAtCall: 0,
		clientSpeechEpochNow: 0,
		...(referenceFrameSeq === undefined ? {} : { referenceFrameSeq }),
	};
}

export function createFakePluginDevice(
	device: ReturnType<typeof createFakeDevice>,
): TsukaimaPlugin {
	return {
		manifest: pluginManifestSchema.parse({
			apiVersion: "1",
			kind: "first-party",
			name: "device-control",
			permissions: [],
			version: "1.0.0",
		}),
		setup(context) {
			context.rpc.register("fenceState", (input) => device.invoke(DEVICE_FENCE_STATE_RPC, input));
			context.rpc.register("fastPathObserve", (input) =>
				device.invoke(DEVICE_FAST_PATH_OBSERVE_RPC, input),
			);
			context.rpc.register("dispatchActionChunk", (input) =>
				device.invoke(DEVICE_DISPATCH_ACTION_CHUNK_RPC, input),
			);
		},
	};
}

export function createFakePluginModel(liveSession: PluginLiveSessionProvider): TsukaimaPlugin {
	const provider = createModelProvider(liveSession);
	return {
		manifest: pluginManifestSchema.parse({
			apiVersion: "1",
			kind: "first-party",
			name: "synthetic-realtime-provider",
			permissions: [],
			version: "1.0.0",
		}),
		setup(context) {
			context.models.registerProvider(provider);
		},
	};
}
