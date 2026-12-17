import { randomUUID } from "node:crypto";
import {
	DeviceBinaryFrameKind,
	decodeFastInputPayload,
	decodeTskbFrame,
	encodeTskbFrame,
	packTskbFlags,
	unpackStreamSlot,
	type DeviceConsoleServerMessage,
	type DeviceStreamCodec,
	type TskbDecodedFrame,
} from "@tsukaima/contracts";
import { evaluateHumanYieldFence, evaluateTargetAppFence } from "./policy-fence.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

export type StreamRelayMode = "webcodecs" | "jpeg-stream";
export type PreferStreamOption = "auto" | "h264" | "hevc" | "av1" | "jpeg" | "polling" | undefined;

export interface StreamSubscriber {
	readonly id: string;
	readonly sendBinary: (packet: Uint8Array) => void;
	readonly sendJson: (message: DeviceConsoleServerMessage) => void;
}

export interface StreamSubscribeOptions {
	readonly bitrateKbps?: number;
	readonly codec: DeviceStreamCodec;
	readonly fps: number;
	readonly keyframeIntervalSec?: number;
	readonly maxWidth: number;
}

export interface StreamSubscriptionInfo {
	readonly codec: DeviceStreamCodec;
	readonly fps: number;
	readonly mode: StreamRelayMode;
	readonly streamId: string;
	readonly streamSlot: number;
}

export interface FastInputForwardOptions {
	readonly checkHumanYield?: boolean;
	readonly requireTakeover?: boolean;
	readonly takeoverActive?: boolean;
}

export interface FastInputForwardResult {
	readonly forwarded: boolean;
	readonly reason?: string;
}

interface ActiveStreamState {
	readonly codec: DeviceStreamCodec;
	readonly fps: number;
	readonly maxWidth: number;
	readonly mode: StreamRelayMode;
	readonly nodeId: string;
	readonly streamId: string;
	readonly streamSlot: number;
	readonly subscribers: Set<StreamSubscriber>;
	readonly targetId: string;
}

const MAX_STREAM_SLOTS = 256;

export function selectStreamCodec(
	preferStream: PreferStreamOption,
	videoCodecs: readonly DeviceStreamCodec[],
): DeviceStreamCodec | null {
	if (preferStream === "polling" || videoCodecs.length === 0) return null;
	if (
		preferStream === "h264" ||
		preferStream === "hevc" ||
		preferStream === "av1" ||
		preferStream === "jpeg"
	) {
		return videoCodecs.includes(preferStream) ? preferStream : (videoCodecs[0] ?? null);
	}
	return videoCodecs[0] ?? null;
}

export async function fetchStreamTreeMessage(
	gateway: DeviceGatewayService,
	targetId: string,
): Promise<Extract<DeviceConsoleServerMessage, { type: "console.tree" }> | null> {
	const located = gateway.findTarget(targetId);
	if (located === null || !located.target.capabilities.includes("ui.tree")) return null;
	try {
		const obs = await gateway.observe({
			includeFrame: false,
			includeUiTree: true,
			maxUiNodes: 100,
			somGrid: false,
			targetId,
		});
		return {
			capturedAtMs: obs.capturedAtMs,
			targetId,
			type: "console.tree",
			uiNodes: obs.uiNodes ?? [],
			...(obs.uiTreeSkippedReason === undefined
				? {}
				: { uiTreeSkippedReason: obs.uiTreeSkippedReason }),
		};
	} catch {
		return null;
	}
}

function rewriteTskbStreamSlot(
	rawPacket: Uint8Array,
	streamSlot: number,
	originalFlags: number,
): Uint8Array {
	const copy = new Uint8Array(rawPacket);
	const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
	view.setUint16(6, packTskbFlags(streamSlot, originalFlags & 0xff), false);
	return copy;
}

function toSubscriptionInfo(state: ActiveStreamState): StreamSubscriptionInfo {
	return {
		codec: state.codec,
		fps: state.fps,
		mode: state.mode,
		streamId: state.streamId,
		streamSlot: state.streamSlot,
	};
}

export class DeviceStreamRelayHub {
	private readonly disposeBinaryMedia: () => void;
	private readonly disposeNodeDisconnected: () => void;
	private readonly gateway: DeviceGatewayService;
	private readonly nodeSlots = new Map<string, Map<number, ActiveStreamState>>();
	private readonly streamsByTarget = new Map<string, ActiveStreamState>();

	public constructor(gateway: DeviceGatewayService) {
		this.gateway = gateway;
		this.disposeBinaryMedia = gateway.onBinaryMedia((nodeId, rawPacket, decoded) => {
			this.handleNodeBinaryMedia(nodeId, rawPacket, decoded);
		});
		this.disposeNodeDisconnected = gateway.onNodeDisconnected((nodeId) => {
			this.handleNodeDisconnected(nodeId);
		});
	}

	public stop(): void {
		this.disposeBinaryMedia();
		this.disposeNodeDisconnected();
		for (const state of Array.from(this.streamsByTarget.values())) {
			for (const subscriber of state.subscribers) {
				try {
					subscriber.sendJson({
						active: false,
						mode: "polling",
						targetId: state.targetId,
						type: "console.stream",
					});
				} catch {}
			}
		}
		this.streamsByTarget.clear();
		this.nodeSlots.clear();
	}

	public getActiveStream(targetId: string): StreamSubscriptionInfo | null {
		const state = this.streamsByTarget.get(targetId);
		return state === undefined ? null : toSubscriptionInfo(state);
	}

	public async subscribe(
		targetId: string,
		subscriber: StreamSubscriber,
		options: StreamSubscribeOptions,
	): Promise<StreamSubscriptionInfo> {
		const existing = this.streamsByTarget.get(targetId);
		if (existing !== undefined) {
			existing.subscribers.add(subscriber);
			await this.gateway
				.sendStreamCommand(existing.nodeId, {
					command: "stream.keyframe",
					streamId: existing.streamId,
					targetId,
				})
				.catch(() => undefined);
			return toSubscriptionInfo(existing);
		}

		const located = this.gateway.findTarget(targetId);
		if (located === null) {
			throw new Error(`target_not_found:${targetId}`);
		}
		const streamSlot = this.allocateSlot(located.nodeId);
		if (streamSlot === null) {
			throw new Error(`stream_slots_exhausted:${located.nodeId}`);
		}

		const fps = Math.min(60, Math.max(1, options.fps));
		const maxWidth = Math.min(3_840, Math.max(160, Math.trunc(options.maxWidth)));
		const mode: StreamRelayMode = options.codec === "jpeg" ? "jpeg-stream" : "webcodecs";
		const streamId = randomUUID();
		const state: ActiveStreamState = {
			codec: options.codec,
			fps,
			maxWidth,
			mode,
			nodeId: located.nodeId,
			streamId,
			streamSlot,
			subscribers: new Set([subscriber]),
			targetId,
		};

		this.streamsByTarget.set(targetId, state);
		this.getOrCreateNodeSlotMap(located.nodeId).set(streamSlot, state);

		try {
			await this.gateway.sendStreamCommand(located.nodeId, {
				...(options.bitrateKbps === undefined ? {} : { bitrateKbps: options.bitrateKbps }),
				codec: options.codec,
				command: "stream.start",
				fps,
				...(options.keyframeIntervalSec === undefined
					? {}
					: { keyframeIntervalSec: options.keyframeIntervalSec }),
				maxWidth,
				streamId,
				streamSlot,
				targetId,
			});
		} catch (error) {
			if (this.streamsByTarget.get(targetId) === state) {
				this.releaseStream(state);
			}
			throw error;
		}

		return toSubscriptionInfo(state);
	}

	public unsubscribe(targetId: string, subscriber: StreamSubscriber): void {
		const state = this.streamsByTarget.get(targetId);
		if (state === undefined) return;
		state.subscribers.delete(subscriber);
		if (state.subscribers.size > 0) return;

		this.releaseStream(state);
		void this.gateway
			.sendStreamCommand(state.nodeId, {
				command: "stream.stop",
				streamId: state.streamId,
				targetId,
			})
			.catch(() => undefined);
	}

	public async requestKeyframe(targetId: string): Promise<boolean> {
		const state = this.streamsByTarget.get(targetId);
		if (state === undefined) return false;
		try {
			await this.gateway.sendStreamCommand(state.nodeId, {
				command: "stream.keyframe",
				streamId: state.streamId,
				targetId,
			});
			return true;
		} catch {
			return false;
		}
	}

	public handleNodeBinaryMedia(
		nodeId: string,
		rawPacket: Uint8Array,
		decodedHeader: TskbDecodedFrame,
	): void {
		const streamSlot = unpackStreamSlot(decodedHeader.flags);
		const state = this.nodeSlots.get(nodeId)?.get(streamSlot);
		if (state === undefined) return;
		for (const subscriber of state.subscribers) {
			try {
				subscriber.sendBinary(rawPacket);
			} catch {}
		}
	}

	public forwardFastInput(
		targetId: string,
		rawPacket: Uint8Array,
		options: FastInputForwardOptions = {},
	): FastInputForwardResult {
		if (!this.gateway.config.enabled) {
			return { forwarded: false, reason: "disabled" };
		}
		if (options.requireTakeover === true && options.takeoverActive !== true) {
			return { forwarded: false, reason: "takeover_not_active" };
		}
		const decoded = decodeTskbFrame(rawPacket);
		if (
			decoded === null ||
			decoded.kind !== DeviceBinaryFrameKind.FAST_INPUT ||
			decodeFastInputPayload(decoded.payload) === null
		) {
			return { forwarded: false, reason: "invalid_fast_input_frame" };
		}
		const located = this.gateway.findTarget(targetId);
		if (located === null) {
			return { forwarded: false, reason: "target_not_found" };
		}
		const appFence = evaluateTargetAppFence(located.target.activeApp, this.gateway.config);
		if (!appFence.allowed) {
			return { forwarded: false, reason: appFence.reason };
		}
		if (options.checkHumanYield === true) {
			const yieldFence = evaluateHumanYieldFence(located.target);
			if (!yieldFence.allowed) {
				return { forwarded: false, reason: yieldFence.reason };
			}
		}

		const active = this.streamsByTarget.get(targetId);
		const resolvedSlot = active !== undefined ? active.streamSlot : unpackStreamSlot(decoded.flags);
		const fenceState = this.gateway.getNodeFenceState(located.nodeId);

		let outPacket: Uint8Array;
		if (fenceState?.agentBootNonce !== undefined && decoded.metaBytes.byteLength === 0) {
			if (options.takeoverActive !== true) {
				return { forwarded: false, reason: "fence_meta_required" };
			}
			const stamped = this.gateway.stampOperatorTakeover(located.nodeId);
			outPacket = encodeTskbFrame({
				flags: packTskbFlags(resolvedSlot, decoded.flags & 0xff),
				kind: DeviceBinaryFrameKind.FAST_INPUT,
				meta: {
					agentBootNonce: stamped?.agentBootNonce ?? fenceState.agentBootNonce,
					source: "operator_takeover",
					takeoverEpoch: stamped?.takeoverEpoch ?? fenceState.takeoverEpoch,
				},
				payload: decoded.payload,
				seq: decoded.seq,
				timestampUs: decoded.timestampUs,
			});
		} else {
			outPacket =
				unpackStreamSlot(decoded.flags) !== resolvedSlot
					? rewriteTskbStreamSlot(rawPacket, resolvedSlot, decoded.flags)
					: rawPacket;
		}

		const sent = this.gateway.sendBinaryToNode(located.nodeId, outPacket);
		return sent ? { forwarded: true } : { forwarded: false, reason: "node_binary_unavailable" };
	}

	public handleNodeDisconnected(nodeId: string): void {
		const slots = this.nodeSlots.get(nodeId);
		if (slots === undefined) return;
		this.nodeSlots.delete(nodeId);
		for (const state of slots.values()) {
			if (this.streamsByTarget.get(state.targetId) === state) {
				this.streamsByTarget.delete(state.targetId);
			}
			for (const subscriber of state.subscribers) {
				try {
					subscriber.sendJson({
						active: false,
						mode: "polling",
						targetId: state.targetId,
						type: "console.stream",
					});
				} catch {}
			}
		}
	}

	private getOrCreateNodeSlotMap(nodeId: string): Map<number, ActiveStreamState> {
		let slots = this.nodeSlots.get(nodeId);
		if (slots === undefined) {
			slots = new Map();
			this.nodeSlots.set(nodeId, slots);
		}
		return slots;
	}

	private allocateSlot(nodeId: string): number | null {
		const slots = this.nodeSlots.get(nodeId);
		for (let slot = 0; slot < MAX_STREAM_SLOTS; slot += 1) {
			if (slots === undefined || !slots.has(slot)) return slot;
		}
		return null;
	}

	private releaseStream(state: ActiveStreamState): void {
		this.streamsByTarget.delete(state.targetId);
		const slots = this.nodeSlots.get(state.nodeId);
		if (slots !== undefined) {
			if (slots.get(state.streamSlot) === state) {
				slots.delete(state.streamSlot);
			}
			if (slots.size === 0) {
				this.nodeSlots.delete(state.nodeId);
			}
		}
	}
}
