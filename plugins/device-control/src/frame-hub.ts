import type {
	DeviceObservationResult,
	DevicePreviewFrameMeta,
	DeviceTargetDescriptor,
	DeviceTakeoverLeaseResult,
	DeviceUiNode,
} from "@tsukaima/contracts";
import { renderSomAndScaleFrame, type RenderedDeviceFrame } from "./som-renderer.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

export interface HubCapturedFrame {
	readonly bytes?: Uint8Array;
	readonly meta: DevicePreviewFrameMeta;
}

export interface AcquirePreviewFrameOptions {
	readonly fresh?: boolean;
	readonly includeUiTree?: boolean;
	readonly maxAgeMs?: number;
	readonly maxWidth?: number;
	readonly signal?: AbortSignal;
	readonly som?: boolean;
	readonly targetId: string;
}

interface RawFrameCacheEntry {
	readonly observation: DeviceObservationResult;
	readonly rawBytes?: Uint8Array;
	readonly seq: number;
	readonly uiNodes?: readonly DeviceUiNode[];
	readonly variants: Map<string, RenderedDeviceFrame>;
}

const DEFAULT_CACHE_MAX_AGE_MS = 900;
const MAX_CACHED_TARGETS = 32;
const MAX_VARIANTS_PER_ENTRY = 6;

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (signal === undefined) return promise;
	if (signal.aborted) return Promise.reject(new Error("command_aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("command_aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		void promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

export class DeviceFrameHub {
	private readonly cache = new Map<string, RawFrameCacheEntry>();
	private readonly disposeGatewaySubscription: () => void;
	private readonly gateway: DeviceGatewayService;
	private readonly inFlight = new Map<string, Promise<RawFrameCacheEntry>>();
	private readonly listeners = new Map<string, Set<(entry: RawFrameCacheEntry) => void>>();
	private nextSeq = 1;
	private readonly takeoverOpenedTargets = new Set<string>();

	public constructor(gateway: DeviceGatewayService) {
		this.gateway = gateway;
		this.disposeGatewaySubscription = gateway.onObservation((obs) => {
			this.ingestRawObservation(obs);
		});
	}

	public stop(): void {
		this.disposeGatewaySubscription();
		this.cache.clear();
		this.inFlight.clear();
		this.listeners.clear();
		this.takeoverOpenedTargets.clear();
	}

	public subscribeTarget(
		targetId: string,
		listener: (obs: DeviceObservationResult) => void,
	): () => void {
		let bucket = this.listeners.get(targetId);
		if (bucket === undefined) {
			bucket = new Set();
			this.listeners.set(targetId, bucket);
		}
		const wrapped = (entry: RawFrameCacheEntry) => listener(entry.observation);
		bucket.add(wrapped);
		return () => {
			const current = this.listeners.get(targetId);
			if (current === undefined) return;
			current.delete(wrapped);
			if (current.size === 0) this.listeners.delete(targetId);
		};
	}

	public async setTakeoverLease(input: {
		readonly active: boolean;
		readonly leaseMs?: number;
		readonly reason?: string;
		readonly targetId: string;
	}): Promise<DeviceTakeoverLeaseResult> {
		const leaseMs = input.active ? Math.min(300_000, Math.max(1_000, input.leaseMs ?? 15_000)) : 0;
		const firstActivation = input.active && !this.takeoverOpenedTargets.has(input.targetId);
		if (input.active) {
			this.takeoverOpenedTargets.add(input.targetId);
		} else {
			this.takeoverOpenedTargets.delete(input.targetId);
		}
		const res = await this.gateway.setHumanYieldLease(
			input.targetId,
			leaseMs,
			input.reason ?? "webui_live_takeover",
			firstActivation,
		);
		return {
			active: input.active && res.ok,
			...(res.humanOverrideUntilMs === undefined
				? {}
				: { humanOverrideUntilMs: res.humanOverrideUntilMs }),
			ok: res.ok,
			targetId: input.targetId,
		};
	}

	public async acquireFrame(options: AcquirePreviewFrameOptions): Promise<HubCapturedFrame> {
		const maxWidth = Math.min(2_560, Math.max(160, Math.trunc(options.maxWidth ?? 640)));
		const som = options.som === true;
		const maxAgeMs = options.maxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;
		const needUiTree = options.includeUiTree ?? som;

		let located = this.gateway.findTarget(options.targetId);
		if (located === null) {
			await this.gateway.refreshLocalProviders();
			located = this.gateway.findTarget(options.targetId);
		}
		if (located === null) {
			throw new Error(`target_not_found:${options.targetId}`);
		}

		const now = Date.now();
		const cached = this.cache.get(options.targetId);
		const cacheFreshEnough =
			options.fresh !== true &&
			cached !== undefined &&
			now - cached.observation.capturedAtMs <= maxAgeMs &&
			(!needUiTree ||
				cached.uiNodes !== undefined ||
				!located.target.capabilities.includes("ui.tree"));

		const entry = cacheFreshEnough
			? cached!
			: await this.fetchSingleFlight(options.targetId, needUiTree, located.target, options.signal);

		const latestTarget = this.gateway.findTarget(options.targetId)?.target ?? located.target;
		return this.renderEntryVariant(entry, latestTarget, maxWidth, som);
	}

	private fetchSingleFlight(
		targetId: string,
		includeUiTree: boolean,
		target: DeviceTargetDescriptor,
		signal?: AbortSignal,
	): Promise<RawFrameCacheEntry> {
		const treeKey = `${targetId}:tree`;
		const flightKey = includeUiTree ? treeKey : `${targetId}:frame`;
		const existing = !includeUiTree
			? (this.inFlight.get(treeKey) ?? this.inFlight.get(flightKey))
			: this.inFlight.get(treeKey);
		if (existing !== undefined) {
			return raceAbort(existing, signal);
		}

		const canCaptureFrame = target.capabilities.includes("frame.capture");
		const canReadTree = includeUiTree && target.capabilities.includes("ui.tree");

		const run = (async (): Promise<RawFrameCacheEntry> => {
			if (!canCaptureFrame) {
				const synthetic: DeviceObservationResult = {
					...(target.activeApp === undefined ? {} : { activeApp: target.activeApp }),
					capturedAtMs: Date.now(),
					frameUnavailableReason:
						"Target does not advertise frame.capture (headless SSH session). Start a desktop session or launch headless Waydroid/Cage/Weston first.",
					resolution: target.resolution,
					targetId,
				};
				return this.ingestRawObservation(synthetic);
			}
			const obs = await this.gateway.observe({
				includeFrame: true,
				includeUiTree: canReadTree,
				maxUiNodes: 80,
				somGrid: false,
				targetId,
			});
			return this.cache.get(targetId) ?? this.ingestRawObservation(obs);
		})().finally(() => {
			if (this.inFlight.get(flightKey) === run) {
				this.inFlight.delete(flightKey);
			}
		});

		this.inFlight.set(flightKey, run);
		return raceAbort(run, signal);
	}

	private ingestRawObservation(obs: DeviceObservationResult): RawFrameCacheEntry {
		const rawBytes =
			obs.frame === undefined
				? undefined
				: new Uint8Array(Buffer.from(obs.frame.base64Data, "base64"));
		const prev = this.cache.get(obs.targetId);
		const uiNodes = obs.uiNodes ?? prev?.uiNodes ?? this.gateway.cachedUiNodes(obs.targetId);
		const entry: RawFrameCacheEntry = {
			observation: obs,
			...(rawBytes === undefined ? {} : { rawBytes }),
			seq: this.nextSeq++,
			...(uiNodes === undefined ? {} : { uiNodes }),
			variants: new Map(),
		};
		if (!this.cache.has(obs.targetId) && this.cache.size >= MAX_CACHED_TARGETS) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey !== undefined) this.cache.delete(oldestKey);
		}
		this.cache.set(obs.targetId, entry);

		const subscribers = this.listeners.get(obs.targetId);
		if (subscribers !== undefined) {
			for (const listener of subscribers) {
				try {
					listener(entry);
				} catch {}
			}
		}
		return entry;
	}

	private renderEntryVariant(
		entry: RawFrameCacheEntry,
		target: DeviceTargetDescriptor,
		maxWidth: number,
		som: boolean,
	): HubCapturedFrame {
		const now = Date.now();
		const activeYield =
			target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > now
				? target.humanYieldUntilMs
				: undefined;
		const activeApp = entry.observation.activeApp ?? target.activeApp;
		const uiNodeCount = entry.uiNodes?.length ?? 0;

		if (entry.rawBytes === undefined || entry.observation.frame === undefined) {
			return {
				meta: {
					...(activeApp === undefined ? {} : { activeApp }),
					autopilotActive: target.autopilot?.active === true,
					capturedAtMs: entry.observation.capturedAtMs,
					frameUnavailableReason:
						entry.observation.frameUnavailableReason ??
						"Viewport frame is unavailable on this target.",
					height: entry.observation.resolution.height,
					...(activeYield === undefined ? {} : { humanOverrideUntilMs: activeYield }),
					mimeType: "image/png",
					nativeResolution: entry.observation.resolution,
					seq: entry.seq,
					somAnnotated: false,
					targetId: entry.observation.targetId,
					uiNodeCount,
					width: entry.observation.resolution.width,
				},
			};
		}

		const variantKey = `${maxWidth}:${som ? "som" : "raw"}`;
		let rendered = entry.variants.get(variantKey);
		if (rendered === undefined) {
			if (entry.observation.frame.somAnnotated === true && som) {
				rendered = renderSomAndScaleFrame(
					{
						bytes: entry.rawBytes,
						maxWidth,
						mimeType: entry.observation.frame.mimeType,
						somGrid: false,
					},
					entry.observation.resolution,
				);
				rendered = { ...rendered, somAnnotated: true };
			} else {
				rendered = renderSomAndScaleFrame(
					{
						bytes: entry.rawBytes,
						maxWidth,
						mimeType: entry.observation.frame.mimeType,
						somGrid: som,
						...(entry.uiNodes === undefined ? {} : { uiNodes: entry.uiNodes }),
					},
					entry.observation.resolution,
				);
			}
			if (entry.variants.size >= MAX_VARIANTS_PER_ENTRY) {
				const firstKey = entry.variants.keys().next().value;
				if (firstKey !== undefined) entry.variants.delete(firstKey);
			}
			entry.variants.set(variantKey, rendered);
		}

		return {
			bytes: rendered.bytes,
			meta: {
				...(activeApp === undefined ? {} : { activeApp }),
				autopilotActive: target.autopilot?.active === true,
				capturedAtMs: entry.observation.capturedAtMs,
				height: rendered.height,
				...(activeYield === undefined ? {} : { humanOverrideUntilMs: activeYield }),
				mimeType: rendered.mimeType,
				nativeResolution: entry.observation.resolution,
				seq: entry.seq,
				somAnnotated: rendered.somAnnotated,
				targetId: entry.observation.targetId,
				uiNodeCount,
				width: rendered.width,
			},
		};
	}
}
