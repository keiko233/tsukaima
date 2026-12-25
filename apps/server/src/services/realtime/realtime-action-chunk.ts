import {
	ActionChunkSchema,
	ActionChunkResultSchema,
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	canonicalizeKeyToken,
	type ActionChunk,
	type ActionStep,
	type CandidateElement,
	type DeviceActionStep,
	type NormPoint10k,
} from "@tsukaima/contracts";
import type { FrameFenceEntry } from "./frame-fence-ring.ts";
import {
	buildRealtimeToolErrorResult,
	realtimeErrorMessage,
	type RealtimeToolFunctionResult,
} from "./realtime-tool-result.ts";

export const REALTIME_ACTION_CHUNK_MAX_DURATION_MS = 3_500;
const MAX_TEXT_SLOT_CHARS = 2_048;

const NEEDS_CLIPBOARD_REGEX = /[\r\n\t]|[^\x20-\x7E]/u;
const ATOMIC_CLIPBOARD_DURATION_MS = 220;

/**
 * Selects atomic clipboard paste for multi-line or non-ASCII/CJK text
 * to avoid editor auto-indent / IME corruption while keeping single-line ASCII on keystroke.
 */
export function selectTypeSlotMethod(text: string): "clipboard" | "keystroke" {
	if (text.length === 0) return "keystroke";
	return NEEDS_CLIPBOARD_REGEX.test(text) ? "clipboard" : "keystroke";
}

export type RealtimeActionChunkBuildErrorCode =
	| "ACTION_CHUNK_DURATION_EXCEEDED"
	| "INVALID_ACTION_CHUNK"
	| "INVALID_ACTION_STEP"
	| "STALE_REFERENCE_FRAME"
	| "UNSUPPORTED_ACTION_STEP";

export interface RealtimeActionChunkBuildError {
	readonly code: RealtimeActionChunkBuildErrorCode;
	readonly ok: false;
	readonly reason: string;
}

export type RealtimeActionChunkBuildResult =
	| { readonly chunk: ActionChunk; readonly ok: true }
	| RealtimeActionChunkBuildError;

function failure(
	code: RealtimeActionChunkBuildErrorCode,
	reason: string,
): RealtimeActionChunkBuildError {
	return { code, ok: false, reason };
}

function stepActionName(step: DeviceActionStep): string {
	return "action" in step ? step.action : step.kind;
}

function candidateKey(value: string): string | undefined {
	const match = /^(?:e|#)?0*([1-9][0-9]*)$/iu.exec(value.trim());
	return match?.[1];
}

function resolveCandidate(ref: string, frame: FrameFenceEntry): CandidateElement | undefined {
	const key = candidateKey(ref);
	return frame.resolvedCandidates.find(
		(candidate) =>
			candidate.id === ref ||
			candidate.semanticNodeUid === ref ||
			(key !== undefined && candidateKey(candidate.id) === key),
	);
}

function clamp10k(value: number): number {
	return Math.min(10_000, Math.max(0, Math.round(value)));
}

function clampDelta10k(value: number): number {
	return Math.min(10_000, Math.max(-10_000, Math.round(value)));
}

function point10k(x: number, y: number): NormPoint10k {
	return [clamp10k(x * 10), clamp10k(y * 10)];
}

function candidateCenter10k(candidate: CandidateElement): NormPoint10k {
	const [xMin, yMin, xMax, yMax] = candidate.bbox10k;
	return [clamp10k((xMin + xMax) / 2), clamp10k((yMin + yMax) / 2)];
}

type ClickTarget =
	| {
			readonly ok: true;
			readonly point10k?: NormPoint10k | undefined;
			readonly targetId?: CandidateElement["id"] | undefined;
	  }
	| RealtimeActionChunkBuildError;

function clickTarget(
	step: {
		readonly targetRef?: string | undefined;
		readonly x?: number | undefined;
		readonly y?: number | undefined;
	},
	frame: FrameFenceEntry,
): ClickTarget {
	if (step.targetRef !== undefined) {
		const candidate = resolveCandidate(step.targetRef, frame);
		if (candidate === undefined) {
			return failure("STALE_REFERENCE_FRAME", `candidate_not_found:${step.targetRef}`);
		}
		return { ok: true, targetId: candidate.id };
	}
	if (step.x !== undefined && step.y !== undefined) {
		return { ok: true, point10k: point10k(step.x, step.y) };
	}
	return failure("INVALID_ACTION_STEP", "click_requires_target_ref_or_coordinates");
}

function clickStep(
	button: Extract<ActionStep, { op: "click" }>["button"],
	target: Extract<ClickTarget, { ok: true }>,
	outputId: string,
): ActionStep {
	return {
		button,
		op: "click",
		outputId,
		requireCasLock: true,
		...(target.point10k === undefined ? {} : { point10k: target.point10k }),
		...(target.targetId === undefined ? {} : { targetId: target.targetId }),
	};
}

function convertPointerStep(
	step: Extract<DeviceActionStep, { kind: "pointer" }>,
	frame: FrameFenceEntry,
	outputId: string,
): ActionStep | RealtimeActionChunkBuildError {
	switch (step.action) {
		case "click":
		case "double_click":
		case "right_click": {
			const target = clickTarget(step, frame);
			if (!target.ok) return target;
			const button =
				step.action === "double_click"
					? "double"
					: step.action === "right_click"
						? "right"
						: "left";
			return clickStep(button, target, outputId);
		}
		case "scroll": {
			if (step.deltaY === undefined) {
				return failure("INVALID_ACTION_STEP", "scroll_requires_delta_y");
			}
			let anchor10k: NormPoint10k = [5_000, 5_000];
			if (step.targetRef !== undefined) {
				const candidate = resolveCandidate(step.targetRef, frame);
				if (candidate === undefined) {
					return failure("STALE_REFERENCE_FRAME", `candidate_not_found:${step.targetRef}`);
				}
				anchor10k = candidateCenter10k(candidate);
			} else if (step.x !== undefined && step.y !== undefined) {
				anchor10k = point10k(step.x, step.y);
			}
			return {
				anchor10k,
				dx10k: 0,
				dy10k: clampDelta10k(step.deltaY * 10),
				op: "scroll",
				outputId,
			};
		}
		default:
			return failure("UNSUPPORTED_ACTION_STEP", `unsupported_step:pointer:${step.action}`);
	}
}

function convertKeyboardStep(
	step: Extract<DeviceActionStep, { kind: "keyboard" }>,
	outputId: string,
	slotIndex: number,
	resolvedTextSlots: Record<string, string>,
): ActionStep | RealtimeActionChunkBuildError {
	switch (step.action) {
		case "press": {
			const chord = step.key === undefined ? "" : canonicalizeKeyToken(step.key);
			if (chord.length === 0) return failure("INVALID_ACTION_STEP", "press_requires_key");
			return { chord, op: "key", outputId };
		}
		case "hotkey": {
			const keys = step.keys ?? (step.key === undefined ? [] : [step.key]);
			const chord = keys
				.map((key) => canonicalizeKeyToken(key))
				.filter((key) => key.length > 0)
				.join("+");
			if (chord.length === 0) return failure("INVALID_ACTION_STEP", "hotkey_requires_keys");
			return { chord, op: "key", outputId };
		}
		case "type_text": {
			const text = step.text ?? "";
			if (text.length > MAX_TEXT_SLOT_CHARS) {
				return failure("INVALID_ACTION_STEP", "type_text_exceeds_text_slot_limit");
			}
			const textSlotKey = `t${slotIndex}`;
			resolvedTextSlots[textSlotKey] = text;
			return {
				clearFirst: false,
				method: selectTypeSlotMethod(text),
				op: "type_slot",
				outputId,
				pasteChord: "auto",
				textSlotKey,
			};
		}
		default:
			return failure("UNSUPPORTED_ACTION_STEP", `unsupported_step:keyboard:${step.action}`);
	}
}

function convertA11yStep(
	step: Extract<DeviceActionStep, { kind: "a11y" }>,
	frame: FrameFenceEntry,
	outputId: string,
): ActionStep | RealtimeActionChunkBuildError {
	if (step.action !== "click" || step.targetRef === undefined) {
		return failure("UNSUPPORTED_ACTION_STEP", `unsupported_step:a11y:${step.action}`);
	}
	const target = clickTarget({ targetRef: step.targetRef }, frame);
	if (!target.ok) return target;
	return clickStep("left", target, outputId);
}

function estimateActionStepDurationMs(
	step: ActionStep,
	resolvedTextSlots: Readonly<Record<string, string>>,
): number {
	switch (step.op) {
		case "click":
			if (step.button === "double") return 250;
			if (step.button === "right") return 200;
			return 150;
		case "type_slot":
			return step.method === "clipboard"
				? ATOMIC_CLIPBOARD_DURATION_MS
				: 100 + (resolvedTextSlots[step.textSlotKey]?.length ?? 0) * 10;
		case "key":
			return 100;
		case "scroll":
			return 200;
		case "wait_settled":
			return step.maxWaitMs;
	}
}

/**
 * Converts the realtime tool's device-level steps into a fast-path ActionChunk. Every target
 * reference and candidate is resolved from the frozen ring entry passed in by the server; no
 * client-supplied fence, output frame, or candidate data is accepted here.
 */
export function buildRealtimeActionChunk(input: {
	readonly frame: FrameFenceEntry;
	readonly steps: readonly DeviceActionStep[];
}): RealtimeActionChunkBuildResult {
	if (input.steps.length < 1 || input.steps.length > 4) {
		return failure("INVALID_ACTION_STEP", "expected_1_to_4_action_steps");
	}
	const outputId = input.frame.outputFrame.outputId;
	const resolvedTextSlots: Record<string, string> = {};
	const steps: ActionStep[] = [];
	for (let index = 0; index < input.steps.length; index += 1) {
		const source = input.steps[index];
		if (source === undefined) return failure("INVALID_ACTION_STEP", "missing_action_step");
		let converted: ActionStep | RealtimeActionChunkBuildError;
		switch (source.kind) {
			case "pointer":
				converted = convertPointerStep(source, input.frame, outputId);
				break;
			case "touch":
				if (source.action !== "tap") {
					converted = failure("UNSUPPORTED_ACTION_STEP", `unsupported_step:touch:${source.action}`);
					break;
				}
				converted = (() => {
					const target = clickTarget(source, input.frame);
					if (!target.ok) return target;
					return clickStep("left", target, outputId);
				})();
				break;
			case "keyboard":
				converted = convertKeyboardStep(source, outputId, index, resolvedTextSlots);
				break;
			case "a11y":
				converted = convertA11yStep(source, input.frame, outputId);
				break;
			default:
				converted = failure(
					"UNSUPPORTED_ACTION_STEP",
					`unsupported_step:${source.kind}:${stepActionName(source)}`,
				);
		}
		if ("ok" in converted) return converted;
		steps.push(converted);
	}

	const durationMs = steps.reduce(
		(total, step) => total + estimateActionStepDurationMs(step, resolvedTextSlots),
		0,
	);
	if (durationMs > REALTIME_ACTION_CHUNK_MAX_DURATION_MS) {
		return failure(
			"ACTION_CHUNK_DURATION_EXCEEDED",
			`estimated_action_chunk_duration:${durationMs}ms>${REALTIME_ACTION_CHUNK_MAX_DURATION_MS}ms`,
		);
	}

	const parsed = ActionChunkSchema.safeParse({
		abortOnStagnation: true,
		expectedFocusWindowHash: input.frame.focusWindowHash,
		fence: input.frame.dualFence,
		outputFrame: input.frame.outputFrame,
		referenceFrameSeq: input.frame.frameSeq,
		resolvedCandidates: [...input.frame.resolvedCandidates],
		resolvedTextSlots,
		steps,
	});
	if (!parsed.success) {
		const firstIssue = parsed.error.issues[0];
		const path = firstIssue?.path.join(".") ?? "action_chunk";
		return failure(
			"INVALID_ACTION_CHUNK",
			`${path}:${firstIssue?.message ?? "invalid_action_chunk"}`,
		);
	}
	return { chunk: parsed.data, ok: true };
}

export async function dispatchRealtimeActionChunk(input: {
	readonly callId: string;
	readonly chunk: ActionChunk;
	readonly invokeRpc: (method: string, input: unknown) => Promise<unknown>;
	readonly name: string;
	readonly targetId: string;
}): Promise<RealtimeToolFunctionResult> {
	let raw: unknown;
	try {
		raw = await input.invokeRpc(DEVICE_DISPATCH_ACTION_CHUNK_RPC, {
			chunk: input.chunk,
			targetId: input.targetId,
		});
	} catch (error) {
		return buildRealtimeToolErrorResult({
			callId: input.callId,
			code: "ACTION_DISPATCH_FAILED",
			name: input.name,
			reason: realtimeErrorMessage(error),
		});
	}
	const parsed = ActionChunkResultSchema.safeParse(raw);
	if (!parsed.success) {
		return buildRealtimeToolErrorResult({
			callId: input.callId,
			code: "ACTION_DISPATCH_FAILED",
			name: input.name,
			reason: "invalid_action_chunk_result",
		});
	}
	if (!parsed.data.ok) {
		return buildRealtimeToolErrorResult({
			callId: input.callId,
			code: parsed.data.abortedReason ?? "ACTION_DISPATCH_FAILED",
			name: input.name,
			reason: parsed.data.detail ?? "action_chunk_rejected_by_device",
		});
	}
	return {
		call_id: input.callId,
		event_type: "function_result",
		is_error: false,
		name: input.name,
		result: parsed.data,
	};
}
