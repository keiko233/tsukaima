import {
	ActionChunkResultSchema,
	ActionChunkSchema,
	ActionStepSchema,
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	DEVICE_SEND_FAST_INPUT_RPC,
	FastPathPolicySchema,
	GroundingSourceSchema,
	MAX_TEXT_SLOTS_PER_SUBGOAL,
	RiskTagSchema,
	SubGoalSpecSchema,
	TextSlotKeySchema,
	type ActionChunk,
	type ActionChunkResult,
	type CandidateElement,
	type DeviceActiveApp,
	type DeviceObservationResult,
	type DevicePlatform,
	type DeviceResolution,
	type DualFenceToken,
	type FastInputAction,
	type FastInputFenceMeta,
	type FastInputPayload,
	type GroundingSource,
	type HexNonce64,
	type OutputCoordinateFrame,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import { z } from "zod";
import type { PluginHost } from "../plugin-host.ts";
import type { DeviceGoalObservationResult, DeviceGoalPort } from "./device-goal-adapter.ts";
import { mapFastPathRunToGoalOutcome } from "./fast-path-circuit-breaker.ts";

export { mapFastPathRunToGoalOutcome };

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;
const utf8Encoder = new TextEncoder();

/** Bit-exact FNV-1a 64-bit lowercase 16-hex hash matching Rust `toplevel_privacy.rs`. */
export function fnv1a64Hex(input: string): string {
	let hash = FNV1A_64_OFFSET;
	for (const byte of utf8Encoder.encode(input)) {
		hash ^= BigInt(byte);
		hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
	}
	return hash.toString(16).padStart(16, "0");
}

export function computeActiveAppFocusWindowHash(activeApp?: DeviceActiveApp): string {
	return activeApp === undefined
		? fnv1a64Hex("none")
		: fnv1a64Hex(`${activeApp.appId ?? ""}|${activeApp.windowId ?? ""}`);
}

export interface FastPathFenceState {
	readonly activeApp?: DeviceActiveApp | undefined;
	readonly allocatedRunnerRunEpoch?: number | undefined;
	readonly agentBootNonce: HexNonce64;
	readonly devicePreemptSeq: number;
	readonly outputId?: string | undefined;
	readonly platform: DevicePlatform;
	readonly resolution: DeviceResolution;
	readonly supported: boolean;
	readonly topologyVersion: number;
	readonly tskbExtFenceV1: boolean;
}

export type FastPathObservation = Omit<
	DeviceGoalObservationResult,
	"candidates" | "frameSeq" | "outputFrame" | "privacyBlockedReason" | "privacyRedactedRegions"
> & {
	readonly candidates: CandidateElement[];
	readonly devicePreemptSeq?: number | undefined;
	readonly focusWindowHash?: string | undefined;
	readonly frameSeq: number;
	readonly imageMime?: "image/jpeg" | "image/png" | undefined;
	readonly outputFrame: OutputCoordinateFrame;
	readonly privacyBlockedReason?: string | undefined;
	readonly privacyRedactedRegions?: number | undefined;
	readonly rawJpegBytes?: Uint8Array | undefined;
};

export interface FastPathObserveInput {
	readonly conversationId?: string | undefined;
	readonly fence?: DualFenceToken | undefined;
	readonly groundingOrder?: readonly GroundingSource[] | undefined;
	readonly includeFullWindowForRisk?: boolean | undefined;
	readonly outputId?: string | undefined;
	readonly privacyFailClosed?: boolean | undefined;
	readonly targetId: string;
}

export type AgentFastPathFenceMeta = Extract<
	FastInputFenceMeta,
	{ readonly source: "agent_fast_path" }
>;

interface FastPathSendInputBase {
	readonly action: FastInputAction;
	readonly outputId?: string | undefined;
	readonly payload: FastInputPayload;
	readonly seq?: number | undefined;
	readonly streamSlot?: number | undefined;
	readonly targetId: string;
	readonly timestampUs?: number | undefined;
}

export type FastPathSendInputRequest =
	| (FastPathSendInputBase & {
			readonly fence: DualFenceToken;
			readonly fenceMeta?: undefined;
	  })
	| (FastPathSendInputBase & {
			readonly fence?: undefined;
			readonly fenceMeta: AgentFastPathFenceMeta;
	  });

export interface FastPathDeviceGoalPort extends DeviceGoalPort {
	dispatchActionChunk(
		targetId: string,
		chunk: ActionChunk,
		signal?: AbortSignal,
	): Promise<ActionChunkResult>;
	fastPathObserve(input: FastPathObserveInput, signal?: AbortSignal): Promise<FastPathObservation>;
	getFenceNegotiationState(targetId: string, signal?: AbortSignal): Promise<FastPathFenceState>;
	sendFastInput?(
		input: FastPathSendInputRequest,
		signal?: AbortSignal,
	): Promise<{ readonly ok: boolean }>;
}

export function isFastPathDeviceGoalPort(port: DeviceGoalPort): port is FastPathDeviceGoalPort {
	const candidate = port as Partial<FastPathDeviceGoalPort>;
	return (
		typeof candidate.getFenceNegotiationState === "function" &&
		typeof candidate.fastPathObserve === "function" &&
		typeof candidate.dispatchActionChunk === "function"
	);
}

export interface FastPathPortOptions {
	readonly dispatchChunkTimeoutMs?: number | undefined;
	readonly fastInputTimeoutMs?: number | undefined;
	readonly fastObserveTimeoutMs?: number | undefined;
	readonly fenceStateTimeoutMs?: number | undefined;
}

const DEFAULT_FENCE_STATE_TIMEOUT_MS = 5_000;
const DEFAULT_FAST_OBSERVE_TIMEOUT_MS = 10_000;
const DEFAULT_DISPATCH_CHUNK_TIMEOUT_MS = 15_000;
const DEFAULT_FAST_INPUT_TIMEOUT_MS = 3_000;
const ZERO_BOOT_NONCE: HexNonce64 = "0000000000000000";

const PlannerFastSubGoalPayloadSchema = z.object({
	completionCriteria: z.string().trim().min(1).max(160),
	estimatedDynamicSteps: z.number().int().min(1).max(50),
	groundingOrder: z.array(GroundingSourceSchema).nonempty().optional(),
	objective: z.string().trim().min(1).max(120),
	outputId: z.string().trim().min(1).max(64).optional(),
	policy: FastPathPolicySchema.partial().optional(),
	preApprovedRiskTags: z.array(RiskTagSchema).max(6).default([]),
	preflightChunk: ActionChunkSchema.optional(),
	preflightSteps: z.array(ActionStepSchema).min(1).max(16).optional(),
	subGoalId: z.string().trim().min(1).max(64).optional(),
	textSlots: z
		.record(TextSlotKeySchema, z.string().max(2_048))
		.default({})
		.refine((obj) => Object.keys(obj).length <= MAX_TEXT_SLOTS_PER_SUBGOAL, {
			message: "textSlots exceeds hard cap of 8",
		}),
});

export function buildFallbackOutputFrame(
	resolution: DeviceResolution,
	outputId: string,
	topologyVersion = 0,
): OutputCoordinateFrame {
	return {
		logicalInjectSize: { height: resolution.height, width: resolution.width },
		outputId,
		physicalCaptureSize: { height: resolution.height, width: resolution.width },
		scaleMilli: 1_000,
		topologyVersion,
		transformRot: 0,
	};
}

export function parsePlannerFastSubGoalSpec(input: {
	readonly fenceState: FastPathFenceState;
	readonly goalId: string;
	readonly goalVersion: number;
	readonly initialObs: DeviceObservationResult | undefined;
	readonly modelTurns: number;
	readonly rawJsonText: string;
}): SubGoalSpec {
	const parsed = PlannerFastSubGoalPayloadSchema.parse(JSON.parse(input.rawJsonText));
	const fence: DualFenceToken = {
		agentBootNonce: input.fenceState.agentBootNonce,
		devicePreemptSeq: input.fenceState.devicePreemptSeq,
		runnerRunEpoch: input.fenceState.allocatedRunnerRunEpoch ?? input.goalVersion,
		topologyVersion: input.fenceState.topologyVersion,
	};
	const outputId =
		parsed.outputId ??
		input.initialObs?.outputFrame?.outputId ??
		input.fenceState.outputId ??
		"primary";
	const outFrame =
		input.initialObs?.outputFrame ??
		buildFallbackOutputFrame(
			input.fenceState.resolution,
			outputId,
			input.fenceState.topologyVersion,
		);
	const preflightChunk =
		parsed.preflightChunk ??
		(parsed.preflightSteps === undefined
			? undefined
			: ActionChunkSchema.parse({
					abortOnStagnation: true,
					expectedFocusWindowHash: computeActiveAppFocusWindowHash(input.initialObs?.activeApp),
					fence,
					outputFrame: outFrame,
					referenceFrameSeq: input.initialObs?.frameSeq ?? 0,
					resolvedCandidates: [],
					resolvedTextSlots: parsed.textSlots,
					steps: parsed.preflightSteps,
				}));

	return SubGoalSpecSchema.parse({
		completionCriteria: parsed.completionCriteria,
		estimatedDynamicSteps: parsed.estimatedDynamicSteps,
		fence,
		goalRunId: input.goalId.slice(0, 64),
		...(parsed.groundingOrder === undefined ? {} : { groundingOrder: parsed.groundingOrder }),
		objective: parsed.objective,
		outputId,
		policy: FastPathPolicySchema.parse(parsed.policy ?? {}),
		preApprovedRiskTags: parsed.preApprovedRiskTags,
		...(preflightChunk === undefined ? {} : { preflightChunk }),
		subGoalId: parsed.subGoalId ?? `sg_${input.modelTurns + 1}_${Date.now() % 100_000}`,
		textSlots: parsed.textSlots,
	});
}

export async function raceWithTimeoutAndSignal<T>(
	promise: Promise<T>,
	timeoutMs: number,
	timeoutMessage: string,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new Error(String(signal.reason ?? "aborted"));
	}
	promise.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
				timer.unref?.();
				if (signal !== undefined) {
					onAbort = () =>
						reject(
							signal.reason instanceof Error
								? signal.reason
								: new Error(String(signal.reason ?? "aborted")),
						);
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (signal !== undefined && onAbort !== undefined) {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

function unsupportedFence(raw?: Partial<FastPathFenceState>): FastPathFenceState {
	return {
		agentBootNonce: raw?.agentBootNonce ?? ZERO_BOOT_NONCE,
		...(raw?.allocatedRunnerRunEpoch === undefined
			? {}
			: { allocatedRunnerRunEpoch: raw.allocatedRunnerRunEpoch }),
		devicePreemptSeq: raw?.devicePreemptSeq ?? 0,
		platform: raw?.platform ?? "linux",
		resolution: raw?.resolution ?? { height: 720, width: 1_280 },
		supported: false,
		topologyVersion: raw?.topologyVersion ?? 0,
		tskbExtFenceV1: false,
	};
}

export function createFastPathDeviceGoalPort(
	basePort: DeviceGoalPort,
	pluginHost: () => PluginHost,
	options?: FastPathPortOptions,
): FastPathDeviceGoalPort {
	const fenceStateTimeoutMs = Math.max(
		1,
		options?.fenceStateTimeoutMs ?? DEFAULT_FENCE_STATE_TIMEOUT_MS,
	);
	const fastObserveTimeoutMs = Math.max(
		1,
		options?.fastObserveTimeoutMs ?? DEFAULT_FAST_OBSERVE_TIMEOUT_MS,
	);
	const dispatchChunkTimeoutMs = Math.max(
		1,
		options?.dispatchChunkTimeoutMs ?? DEFAULT_DISPATCH_CHUNK_TIMEOUT_MS,
	);
	const fastInputTimeoutMs = Math.max(
		1,
		options?.fastInputTimeoutMs ?? DEFAULT_FAST_INPUT_TIMEOUT_MS,
	);

	return {
		...basePort,
		async getFenceNegotiationState(targetId, signal): Promise<FastPathFenceState> {
			try {
				const raw = (await raceWithTimeoutAndSignal(
					pluginHost().invokeRpc(DEVICE_FENCE_STATE_RPC, { targetId }),
					fenceStateTimeoutMs,
					`device_fence_state_timeout:${fenceStateTimeoutMs}ms`,
					signal,
				)) as Partial<FastPathFenceState> | undefined;
				if (!raw?.supported) return unsupportedFence(raw);
				return {
					...unsupportedFence(raw),
					...(raw.activeApp === undefined ? {} : { activeApp: raw.activeApp }),
					...(raw.outputId === undefined ? {} : { outputId: raw.outputId }),
					supported: true,
					tskbExtFenceV1: raw.tskbExtFenceV1 === true,
				};
			} catch (error) {
				if (
					signal?.aborted ||
					(error instanceof Error && error.message.startsWith("device_fence_state_timeout:"))
				) {
					throw error;
				}
				return unsupportedFence();
			}
		},
		async fastPathObserve(input, signal): Promise<FastPathObservation> {
			const rpcPayload = {
				targetId: input.targetId,
				...(input.outputId === undefined ? {} : { outputId: input.outputId }),
				...(input.privacyFailClosed === undefined
					? {}
					: { privacyFailClosed: input.privacyFailClosed }),
				...(input.groundingOrder === undefined || input.groundingOrder.length === 0
					? {}
					: { groundingOrder: [...input.groundingOrder] }),
			};
			const raw = (await raceWithTimeoutAndSignal(
				pluginHost().invokeRpc(DEVICE_FAST_PATH_OBSERVE_RPC, rpcPayload),
				fastObserveTimeoutMs,
				`device_fast_observe_timeout:${fastObserveTimeoutMs}ms`,
				signal,
			)) as DeviceGoalObservationResult & Partial<FastPathObservation>;

			const resolution = raw.resolution ?? { height: 720, width: 1_280 };
			const outputFrame =
				raw.outputFrame ??
				buildFallbackOutputFrame(
					resolution,
					input.outputId ?? "primary",
					input.fence?.topologyVersion ?? 0,
				);
			let rawJpegBytes = raw.rawJpegBytes instanceof Uint8Array ? raw.rawJpegBytes : undefined;
			if (
				rawJpegBytes === undefined &&
				raw.privacyBlockedReason === undefined &&
				raw.frame?.base64Data
			) {
				rawJpegBytes = new Uint8Array(Buffer.from(raw.frame.base64Data, "base64"));
			}
			const imageMime: "image/jpeg" | "image/png" | undefined =
				raw.imageMime ??
				(raw.frame === undefined
					? undefined
					: raw.frame.mimeType === "image/png"
						? "image/png"
						: "image/jpeg");

			return {
				...raw,
				candidates: [...(raw.candidates ?? [])],
				frameSeq: raw.frameSeq ?? 0,
				...(imageMime === undefined ? {} : { imageMime }),
				outputFrame,
				...(rawJpegBytes === undefined ? {} : { rawJpegBytes }),
				resolution,
				targetId: raw.targetId ?? input.targetId,
			};
		},
		async dispatchActionChunk(targetId, chunk, signal): Promise<ActionChunkResult> {
			const raw = await raceWithTimeoutAndSignal(
				pluginHost().invokeRpc(DEVICE_DISPATCH_ACTION_CHUNK_RPC, { chunk, targetId }),
				dispatchChunkTimeoutMs,
				`device_dispatch_chunk_timeout:${dispatchChunkTimeoutMs}ms`,
				signal,
			);
			return ActionChunkResultSchema.parse(raw);
		},
		async sendFastInput(input, signal): Promise<{ readonly ok: boolean }> {
			const fence = input.fenceMeta !== undefined ? input.fenceMeta.fence : input.fence;
			const outputId = input.outputId ?? input.fenceMeta?.outputId;
			const res = (await raceWithTimeoutAndSignal(
				pluginHost().invokeRpc(DEVICE_SEND_FAST_INPUT_RPC, {
					action: input.action,
					fence,
					...(outputId === undefined ? {} : { outputId }),
					payload: input.payload,
					...(input.seq === undefined ? {} : { seq: input.seq }),
					source: "agent_fast_path",
					...(input.streamSlot === undefined ? {} : { streamSlot: input.streamSlot }),
					targetId: input.targetId,
					...(input.timestampUs === undefined ? {} : { timestampUs: input.timestampUs }),
				}),
				fastInputTimeoutMs,
				`device_send_fast_input_timeout:${fastInputTimeoutMs}ms`,
				signal,
			)) as { readonly ok?: boolean } | undefined;
			return { ok: res?.ok !== false };
		},
	};
}
