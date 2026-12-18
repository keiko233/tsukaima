import { randomBytes } from "node:crypto";
import {
	ActionChunkResultSchema,
	ActionChunkSchema,
	DeviceTargetFenceStateSchema,
	DualFenceTokenSchema,
	FastInputAction,
	GroundingSourceSchema,
	HexNonce64Schema,
	TSKB_EXT_FENCE_V1,
	encodeFencedFastInputFrame,
	type ActionChunkResult,
	type CandidateElement,
	type DeviceActiveApp,
	type DeviceObservationResult,
	type DeviceTargetDescriptor,
	type DeviceTargetFenceState,
	type DualFenceToken,
	type FastInputPayload,
	type FastPathExitReason,
	type GroundingSource,
	type HexNonce64,
	type NormalizedBounds,
} from "@tsukaima/contracts";
import { z } from "zod";
import {
	DEFAULT_GROUNDING_ORDER,
	HotspotTemplateCandidateSchema,
	buildCandidatesForObservation,
	buildOutputCoordinateFrame,
	computePatchDhash64,
	inferSuspectRiskTags,
	translateSingleActionStep,
	type HotspotTemplateCandidate,
} from "./fast-path-grounding.ts";
import { evaluateHumanYieldFence, evaluateTargetAppFence } from "./policy-fence.ts";
import { decodePngToRgba } from "./som-renderer.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";
import { markSessionTakeoverPreempted, type ConnectedNodeSession } from "./ws-gateway-events.ts";

export {
	HotspotTemplateCandidateSchema,
	computePatchDhash64,
	inferSuspectRiskTags,
	type DeviceTargetFenceState,
	type HotspotTemplateCandidate,
};

export const LOCAL_PROCESS_BOOT_NONCE: HexNonce64 = HexNonce64Schema.parse(
	randomBytes(8).toString("hex"),
);

export interface NodeFenceState {
	readonly agentBootNonce?: string;
	readonly builtin: boolean;
	readonly devicePreemptSeq: number;
	readonly nodeId: string;
	readonly takeoverEpoch: number;
	readonly topologyVersion: number;
	readonly tskbExtFenceV1: boolean;
}

export interface FastPathObserveInput {
	readonly annotateSom?: boolean;
	readonly groundingOrder?: readonly GroundingSource[];
	readonly hotspotTemplates?: readonly HotspotTemplateCandidate[];
	readonly includeUiTree?: boolean;
	readonly outputId?: string;
	readonly privacyFailClosed?: boolean;
	readonly roi?: NormalizedBounds;
	readonly targetId: string;
}

const FastInputActionInputSchema = z.union([
	z.enum(["pointer_move", "pointer_down", "pointer_up", "wheel", "key_down", "key_up"]),
	z.number().int().min(0).max(5),
]);

export const SendFastInputInputSchema = z.object({
	action: FastInputActionInputSchema,
	fence: DualFenceTokenSchema,
	outputId: z.string().trim().min(1).max(64).optional(),
	payload: z.object({
		code: z.number().int().min(0).max(0xffff).default(0),
		deltaX: z.number().int().default(0),
		deltaY: z.number().int().default(0),
		modifiers: z.number().int().min(0).max(0xffff).default(0),
		xTenths: z.number().int().min(0).max(10_000),
		yTenths: z.number().int().min(0).max(10_000),
	}),
	seq: z.number().int().nonnegative().optional(),
	source: z.literal("agent_fast_path").optional(),
	streamSlot: z.number().int().min(0).max(255).optional(),
	targetId: z.string().trim().min(1).max(128),
	timestampUs: z.number().int().nonnegative().optional(),
});
export type SendFastInputInput = z.input<typeof SendFastInputInputSchema>;

export interface SendFastInputResult {
	readonly latestFence?: DualFenceToken;
	readonly ok: boolean;
	readonly reason?: string;
	readonly sent: boolean;
	readonly seq?: number;
}

export interface GatewayFastPathState {
	readonly cachedCandidates: Map<string, readonly CandidateElement[]>;
	fastInputSeq: number;
	readonly frameSeqByTarget: Map<string, number>;
	readonly runnerRunEpochByNode: Map<string, number>;
}

export function createGatewayFastPathState(): GatewayFastPathState {
	return {
		cachedCandidates: new Map(),
		fastInputSeq: 1,
		frameSeqByTarget: new Map(),
		runnerRunEpochByNode: new Map(),
	};
}

export function resolveNodeFenceState(
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	nodeId: string,
): NodeFenceState | null {
	const session = nodes.get(nodeId);
	if (session === undefined) return null;
	const tskbExtFenceV1 =
		session.extensions?.includes(TSKB_EXT_FENCE_V1) === true &&
		session.agentBootNonce !== undefined;
	return {
		...(tskbExtFenceV1 && session.agentBootNonce !== undefined
			? { agentBootNonce: session.agentBootNonce }
			: {}),
		builtin: session.builtin === true,
		devicePreemptSeq: session.devicePreemptSeq ?? 0,
		nodeId: session.nodeId,
		takeoverEpoch:
			session.takeoverEpoch !== undefined && session.takeoverEpoch > 0 ? session.takeoverEpoch : 1,
		topologyVersion: session.topologyVersion ?? 1,
		tskbExtFenceV1,
	};
}

export function stampNodeOperatorTakeover(
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	nodeId: string,
): {
	readonly agentBootNonce: string;
	readonly devicePreemptSeq: number;
	readonly takeoverEpoch: number;
} | null {
	const session = nodes.get(nodeId);
	if (
		session === undefined ||
		session.extensions?.includes(TSKB_EXT_FENCE_V1) !== true ||
		session.agentBootNonce === undefined
	) {
		return null;
	}
	markSessionTakeoverPreempted(session);
	return {
		agentBootNonce: session.agentBootNonce,
		devicePreemptSeq: session.devicePreemptSeq ?? 1,
		takeoverEpoch: session.takeoverEpoch ?? 1,
	};
}

function resolveTargetFenceStateSync(
	session: ConnectedNodeSession | undefined,
	target: DeviceTargetDescriptor,
): DeviceTargetFenceState {
	const tskbExtFenceV1 =
		session?.extensions?.includes(TSKB_EXT_FENCE_V1) === true &&
		session.agentBootNonce !== undefined;
	if (tskbExtFenceV1 && session?.agentBootNonce !== undefined) {
		return DeviceTargetFenceStateSchema.parse({
			...(target.activeApp === undefined ? {} : { activeApp: target.activeApp }),
			agentBootNonce: session.agentBootNonce,
			devicePreemptSeq: session.devicePreemptSeq ?? 0,
			platform: target.platform,
			resolution: target.resolution,
			supported: target.capabilities.includes("frame.capture"),
			topologyVersion: session.topologyVersion ?? 1,
			tskbExtFenceV1: true,
		});
	}
	if (session?.builtin === true) {
		session.agentBootNonce ??= LOCAL_PROCESS_BOOT_NONCE;
		session.devicePreemptSeq ??= 0;
		session.topologyVersion ??= 1;
		return DeviceTargetFenceStateSchema.parse({
			...(target.activeApp === undefined ? {} : { activeApp: target.activeApp }),
			agentBootNonce: session.agentBootNonce,
			devicePreemptSeq: session.devicePreemptSeq,
			platform: target.platform,
			resolution: target.resolution,
			supported: target.capabilities.includes("frame.capture"),
			topologyVersion: session.topologyVersion,
			tskbExtFenceV1: false,
		});
	}
	return DeviceTargetFenceStateSchema.parse({
		...(target.activeApp === undefined ? {} : { activeApp: target.activeApp }),
		agentBootNonce: session?.agentBootNonce ?? "0000000000000000",
		devicePreemptSeq: session?.devicePreemptSeq ?? 0,
		platform: target.platform,
		resolution: target.resolution,
		supported: false,
		topologyVersion: session?.topologyVersion ?? 1,
		tskbExtFenceV1: false,
	});
}

export async function queryTargetFenceState(
	gateway: DeviceGatewayService,
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	state: GatewayFastPathState,
	targetId: string,
): Promise<DeviceTargetFenceState> {
	let located = gateway.findTarget(targetId);
	if (located === null) {
		await gateway.refreshLocalProviders();
		located = gateway.findTarget(targetId);
	}
	if (located === null) throw new Error(`target_not_found:${targetId}`);
	const fenceState = resolveTargetFenceStateSync(nodes.get(located.nodeId), located.target);
	const allocatedRunnerRunEpoch = (state.runnerRunEpochByNode.get(located.nodeId) ?? 0) + 1;
	state.runnerRunEpochByNode.set(located.nodeId, allocatedRunnerRunEpoch);
	return DeviceTargetFenceStateSchema.parse({
		...fenceState,
		allocatedRunnerRunEpoch,
	});
}

export async function executeFastPathObserve(
	gateway: DeviceGatewayService,
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	state: GatewayFastPathState,
	input: FastPathObserveInput,
	signal?: AbortSignal,
): Promise<DeviceObservationResult> {
	const groundingOrder =
		input.groundingOrder !== undefined && input.groundingOrder.length > 0
			? input.groundingOrder.map((s) => GroundingSourceSchema.parse(s))
			: DEFAULT_GROUNDING_ORDER;
	const hotspotTemplates = (input.hotspotTemplates ?? []).map((t) =>
		HotspotTemplateCandidateSchema.parse(t),
	);
	const annotateSom = input.annotateSom ?? true;
	const includeUiTree = input.includeUiTree ?? true;
	const observation = await gateway.observe(
		{
			fastCapture: true,
			fastPathSom: annotateSom,
			includeFrame: true,
			includeUiTree,
			maxUiNodes: 240,
			...(input.outputId === undefined ? {} : { outputId: input.outputId }),
			...(input.privacyFailClosed === undefined
				? {}
				: { privacyFailClosed: input.privacyFailClosed }),
			...(input.roi === undefined ? {} : { roi: input.roi }),
			somGrid: annotateSom,
			targetId: input.targetId,
		},
		signal,
	);
	const located = gateway.findTarget(observation.targetId);
	const session = located === null ? undefined : nodes.get(located.nodeId);
	const effectiveOutputId = (
		input.outputId?.trim() ||
		observation.outputFrame?.outputId ||
		observation.targetId
	).slice(0, 64);
	const prevSeq = state.frameSeqByTarget.get(observation.targetId) ?? 0;
	const frameSeq = observation.frameSeq ?? prevSeq + 1;
	if (frameSeq > prevSeq) state.frameSeqByTarget.set(observation.targetId, frameSeq);
	const outputFrame =
		observation.outputFrame ??
		buildOutputCoordinateFrame(observation, effectiveOutputId, session?.topologyVersion ?? 1);

	if (
		observation.privacyBlockedReason !== undefined ||
		(observation.candidates !== undefined && observation.frame?.mimeType === "image/jpeg")
	) {
		if (annotateSom && observation.candidates !== undefined) {
			state.cachedCandidates.set(observation.targetId, observation.candidates);
		}
		return { ...observation, frameSeq, outputFrame };
	}
	if (!annotateSom) return { ...observation, frameSeq, outputFrame };

	const rgbaSurface =
		observation.frame?.mimeType === "image/png"
			? decodePngToRgba(new Uint8Array(Buffer.from(observation.frame.base64Data, "base64")))
			: undefined;

	const candidates =
		observation.candidates ??
		buildCandidatesForObservation({
			groundingOrder,
			hotspotTemplates,
			observation,
			outputId: effectiveOutputId,
			platform: located?.target.platform ?? "linux",
			rgbaSurface,
		});
	state.cachedCandidates.set(observation.targetId, candidates);

	return { ...observation, candidates, frameSeq, outputFrame };
}

function toLatestDualFence(
	fenceState: DeviceTargetFenceState,
	runnerRunEpoch: number,
): DualFenceToken {
	return {
		agentBootNonce: fenceState.agentBootNonce,
		devicePreemptSeq: fenceState.devicePreemptSeq,
		runnerRunEpoch,
		topologyVersion: fenceState.topologyVersion,
	};
}

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;
const focusHashEncoder = new TextEncoder();

export function fnv1a64Hex(input: string): string {
	let hash = FNV1A_64_OFFSET;
	for (const byte of focusHashEncoder.encode(input)) {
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

export function matchesFocusWindowHash(
	expectedFocusWindowHash: string | undefined,
	activeApp?: DeviceActiveApp,
): boolean {
	const expected = expectedFocusWindowHash?.trim() ?? "";
	if (expected.length === 0 || expected === "*") return true;
	const computed = computeActiveAppFocusWindowHash(activeApp);
	if (computed.toLowerCase() === expected.toLowerCase()) return true;
	if (activeApp === undefined) return expected.toLowerCase() === "none";
	const windowId = activeApp.windowId?.trim();
	if (windowId !== undefined && windowId === expected) return true;
	const appId = activeApp.appId?.trim();
	return appId !== undefined && appId.toLowerCase() === expected.toLowerCase();
}

function isRemoteFenceV1(session: ConnectedNodeSession | undefined): boolean {
	return (
		session?.builtin !== true &&
		session?.extensions?.includes(TSKB_EXT_FENCE_V1) === true &&
		session.agentBootNonce !== undefined
	);
}

function checkTargetAndDualFence(
	gateway: DeviceGatewayService,
	session: ConnectedNodeSession | undefined,
	target: DeviceTargetDescriptor,
	fence: DualFenceToken,
	expectedFocusWindowHash?: string,
): {
	readonly abortedReason?: FastPathExitReason;
	readonly detail?: string;
	readonly latestFence?: DualFenceToken;
	readonly ok: boolean;
} {
	const appFence = evaluateTargetAppFence(target.activeApp, gateway.config);
	if (!appFence.allowed) {
		return {
			abortedReason: "PRIVACY_TOPLEVEL_BLOCKED",
			detail: `${appFence.reason}${appFence.detail ? `:${appFence.detail}` : ""}`,
			ok: false,
		};
	}
	const targetFence = resolveTargetFenceStateSync(session, target);
	const latestFence = targetFence.supported
		? toLatestDualFence(targetFence, fence.runnerRunEpoch)
		: undefined;
	const yieldFence = evaluateHumanYieldFence(target);
	if (!yieldFence.allowed) {
		return {
			abortedReason: "USER_PHYSICAL_PREEMPTED",
			detail: `${yieldFence.reason}${yieldFence.detail ? `:${yieldFence.detail}` : ""}`,
			...(latestFence === undefined ? {} : { latestFence }),
			ok: false,
		};
	}
	if (targetFence.supported) {
		if (fence.agentBootNonce !== targetFence.agentBootNonce) {
			return {
				abortedReason: "USER_PHYSICAL_PREEMPTED",
				detail: `stale_agent_boot_nonce:expected=${targetFence.agentBootNonce},got=${fence.agentBootNonce}`,
				...(latestFence === undefined ? {} : { latestFence }),
				ok: false,
			};
		}
		if (fence.devicePreemptSeq !== targetFence.devicePreemptSeq) {
			return {
				abortedReason: "USER_PHYSICAL_PREEMPTED",
				detail: `stale_device_preempt_seq:expected=${targetFence.devicePreemptSeq},got=${fence.devicePreemptSeq}`,
				...(latestFence === undefined ? {} : { latestFence }),
				ok: false,
			};
		}
		if (fence.topologyVersion !== targetFence.topologyVersion) {
			return {
				abortedReason: "DISPLAY_TOPOLOGY_CHANGED",
				detail: `stale_topology_version:expected=${targetFence.topologyVersion},got=${fence.topologyVersion}`,
				...(latestFence === undefined ? {} : { latestFence }),
				ok: false,
			};
		}
	}
	if (
		!isRemoteFenceV1(session) &&
		!matchesFocusWindowHash(expectedFocusWindowHash, target.activeApp)
	) {
		return {
			abortedReason: "FOCUS_WINDOW_DRIFT_ABORT",
			detail: `focus_window_drift:expected=${expectedFocusWindowHash ?? "*"},actual=${computeActiveAppFocusWindowHash(target.activeApp)}`,
			...(latestFence === undefined ? {} : { latestFence }),
			ok: false,
		};
	}
	return { ...(latestFence === undefined ? {} : { latestFence }), ok: true };
}

export async function executeDispatchActionChunk(
	gateway: DeviceGatewayService,
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	state: GatewayFastPathState,
	targetId: string,
	rawChunk: unknown,
	signal?: AbortSignal,
): Promise<ActionChunkResult> {
	const chunk = ActionChunkSchema.parse(rawChunk);
	let located = gateway.findTarget(targetId);
	if (located === null) {
		await gateway.refreshLocalProviders();
		located = gateway.findTarget(targetId);
	}
	if (located === null) throw new Error(`target_not_found:${targetId}`);
	const session = nodes.get(located.nodeId);
	const isRemoteFence = isRemoteFenceV1(session);

	const precheck = checkTargetAndDualFence(
		gateway,
		session,
		located.target,
		chunk.fence,
		chunk.expectedFocusWindowHash,
	);
	if (!precheck.ok) {
		return ActionChunkResultSchema.parse({
			...(precheck.abortedReason === undefined ? {} : { abortedReason: precheck.abortedReason }),
			completedSteps: 0,
			...(precheck.detail === undefined ? {} : { detail: precheck.detail.slice(0, 512) }),
			...(precheck.latestFence === undefined ? {} : { latestFence: precheck.latestFence }),
			ok: false,
			targetId,
			totalSteps: chunk.steps.length,
		});
	}

	if (isRemoteFence) {
		const rawRes = await gateway.sendNodeCommand(
			located.nodeId,
			{ chunk, command: "act.chunk", targetId },
			signal,
		);
		const parsed = ActionChunkResultSchema.parse(rawRes);
		if (parsed.latestFence !== undefined && session !== undefined) {
			session.devicePreemptSeq = Math.max(
				session.devicePreemptSeq ?? 0,
				parsed.latestFence.devicePreemptSeq,
			);
			session.topologyVersion = Math.max(
				session.topologyVersion ?? 1,
				parsed.latestFence.topologyVersion,
			);
		}
		return { ...parsed, targetId };
	}

	let completedSteps = 0;
	const cachedCandidates = state.cachedCandidates.get(targetId);

	for (const step of chunk.steps) {
		const liveLocated = gateway.findTarget(targetId);
		if (liveLocated === null) throw new Error(`target_not_found:${targetId}`);
		const stepCheck = checkTargetAndDualFence(
			gateway,
			nodes.get(liveLocated.nodeId),
			liveLocated.target,
			chunk.fence,
			chunk.expectedFocusWindowHash,
		);
		if (!stepCheck.ok) {
			return ActionChunkResultSchema.parse({
				...(stepCheck.abortedReason === undefined
					? {}
					: { abortedReason: stepCheck.abortedReason }),
				completedSteps,
				...(stepCheck.detail === undefined ? {} : { detail: stepCheck.detail.slice(0, 512) }),
				...(stepCheck.latestFence === undefined ? {} : { latestFence: stepCheck.latestFence }),
				ok: false,
				targetId,
				totalSteps: chunk.steps.length,
			});
		}

		if (step.op === "wait_settled") {
			await Bun.sleep(Math.min(step.maxWaitMs, 50));
			completedSteps += 1;
			continue;
		}

		const translated = translateSingleActionStep(step, chunk, cachedCandidates, liveLocated.target);
		if (!translated.ok) {
			return ActionChunkResultSchema.parse({
				abortedReason: translated.abortedReason,
				completedSteps,
				detail: translated.detail.slice(0, 512),
				...(stepCheck.latestFence === undefined ? {} : { latestFence: stepCheck.latestFence }),
				ok: false,
				targetId,
				totalSteps: chunk.steps.length,
			});
		}

		if (translated.steps.length > 0) {
			const actOutcome = await gateway.act(
				{
					observeAfter: false,
					settleMs: 40,
					steps: translated.steps,
					targetId,
					yieldOnHumanInput: true,
				},
				signal,
			);
			if (!actOutcome.ok) {
				const refreshedTarget = gateway.findTarget(targetId)?.target ?? liveLocated.target;
				const refreshedFence = resolveTargetFenceStateSync(
					nodes.get(liveLocated.nodeId),
					refreshedTarget,
				);
				const isHuman = actOutcome.abortedReason?.toLowerCase().includes("human") === true;
				return ActionChunkResultSchema.parse({
					abortedReason: isHuman ? "USER_PHYSICAL_PREEMPTED" : "UNKNOWN_INFLIGHT_ESCALATED",
					completedSteps,
					...(actOutcome.abortedReason === undefined
						? {}
						: { detail: actOutcome.abortedReason.slice(0, 512) }),
					...(refreshedFence.supported
						? { latestFence: toLatestDualFence(refreshedFence, chunk.fence.runnerRunEpoch) }
						: {}),
					ok: false,
					targetId,
					totalSteps: chunk.steps.length,
				});
			}
		}
		completedSteps += 1;
	}

	const finalTarget = gateway.findTarget(targetId)?.target ?? located.target;
	const finalFence = resolveTargetFenceStateSync(nodes.get(located.nodeId), finalTarget);
	const settledFrameSeq = Math.max(
		chunk.referenceFrameSeq,
		state.frameSeqByTarget.get(targetId) ?? chunk.referenceFrameSeq,
	);
	return ActionChunkResultSchema.parse({
		completedSteps,
		...(finalFence.supported
			? { latestFence: toLatestDualFence(finalFence, chunk.fence.runnerRunEpoch) }
			: {}),
		ok: true,
		settledFrameSeq,
		targetId,
		totalSteps: chunk.steps.length,
	});
}

export function executeSendFastInput(
	gateway: DeviceGatewayService,
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	state: GatewayFastPathState,
	rawInput: unknown,
): SendFastInputResult {
	if (!gateway.config.enabled) return { ok: false, reason: "disabled", sent: false };
	const parsed = SendFastInputInputSchema.parse(rawInput);
	const located = gateway.findTarget(parsed.targetId);
	if (located === null) return { ok: false, reason: "target_not_found", sent: false };
	const appFence = evaluateTargetAppFence(located.target.activeApp, gateway.config);
	if (!appFence.allowed) return { ok: false, reason: appFence.reason, sent: false };
	const yieldFence = evaluateHumanYieldFence(located.target);
	if (!yieldFence.allowed) return { ok: false, reason: yieldFence.reason, sent: false };

	const nodeFence = resolveNodeFenceState(nodes, located.nodeId);
	if (nodeFence === null || !nodeFence.tskbExtFenceV1 || nodeFence.agentBootNonce === undefined) {
		return { ok: false, reason: "fence_not_negotiated", sent: false };
	}

	const latestFence: DualFenceToken = {
		agentBootNonce: HexNonce64Schema.parse(nodeFence.agentBootNonce),
		devicePreemptSeq: nodeFence.devicePreemptSeq,
		runnerRunEpoch: parsed.fence.runnerRunEpoch,
		topologyVersion: nodeFence.topologyVersion,
	};
	if (parsed.fence.agentBootNonce !== nodeFence.agentBootNonce) {
		return { latestFence, ok: false, reason: "stale_agent_boot_nonce", sent: false };
	}
	if (parsed.fence.devicePreemptSeq !== nodeFence.devicePreemptSeq) {
		return { latestFence, ok: false, reason: "stale_device_preempt_seq", sent: false };
	}
	if (parsed.fence.topologyVersion !== nodeFence.topologyVersion) {
		return { latestFence, ok: false, reason: "stale_topology_version", sent: false };
	}

	const seq = parsed.seq ?? state.fastInputSeq++;
	const payload: FastInputPayload = {
		code: parsed.payload.code,
		deltaX: parsed.payload.deltaX,
		deltaY: parsed.payload.deltaY,
		modifiers: parsed.payload.modifiers,
		xTenths: parsed.payload.xTenths,
		yTenths: parsed.payload.yTenths,
	};
	const actionCode =
		typeof parsed.action === "number"
			? (parsed.action as FastInputAction)
			: FastInputAction[parsed.action];
	const packet = encodeFencedFastInputFrame({
		action: actionCode,
		fenceMeta: {
			fence: parsed.fence,
			...(parsed.outputId === undefined ? {} : { outputId: parsed.outputId }),
			source: "agent_fast_path",
		},
		payload,
		seq,
		...(parsed.streamSlot === undefined ? {} : { streamSlot: parsed.streamSlot }),
		...(parsed.timestampUs === undefined ? {} : { timestampUs: parsed.timestampUs }),
	});
	const sent = gateway.sendBinaryToNode(located.nodeId, packet);
	return sent
		? { ok: true, sent: true, seq }
		: { ok: false, reason: "node_binary_unavailable", sent: false };
}
