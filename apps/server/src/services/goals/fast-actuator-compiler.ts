import {
	ActionChunkSchema,
	canonicalizeKeyChord,
	FAST_ACTUATOR_DEFAULT_WAIT_MS,
	type ActionChunk,
	type ActionStep,
	type FastActuatorVerdict,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import type { PluginModelCompleteRequest } from "@tsukaima/sdk";
import { ESTIMATED_IMAGE_TOKENS } from "./fast-decision-questions.ts";
import type { FastPathObservation } from "./fast-path-port-wiring.ts";
import { computeFocusWindowHash } from "./som-prompt-builder.ts";

export const FAST_ACTUATOR_MAX_OUTPUT_TOKENS = 96;

export const FAST_ACTUATOR_SYSTEM_PROMPT = [
	"You are a zero-thinking direct-coordinate visual actuator.",
	"Output ZERO prose, ZERO explanation, and ZERO chain-of-thought.",
	"Emit exactly one compact JSON object using [0, 1000] normalized screen coordinates.",
	"Valid ops: tap, double_tap, right_click (require x,y); scroll (require non-zero dx or dy, optional x,y); key (require chord); type_slot (require slot); wait (optional ms 50..2000); done; stuck; escalate.",
	"Always include conf (0..1) and risk (0..1).",
	'Example: {"op":"tap","x":500,"y":620,"conf":0.92,"risk":0.05}',
].join("\n");

export interface FastActuatorStepRequest {
	readonly availableTextSlotKeys: readonly string[];
	readonly completionCriteria: string;
	readonly focusedAppId?: string | undefined;
	readonly frameSeq: number;
	readonly imageMime: "image/jpeg" | "image/png";
	readonly objective: string;
	readonly outputId: string;
	readonly rawFrameBytes?: Uint8Array | undefined;
	readonly recentStepDigests: readonly string[];
	readonly somFrameBytes?: Uint8Array | undefined;
}

function clampCoord10k(coord1k: number): number {
	return Math.min(10_000, Math.max(0, Math.round(coord1k * 10)));
}

function clampDelta10k(delta1k: number): number {
	return Math.min(10_000, Math.max(-10_000, Math.round(delta1k * 10)));
}

export function selectActuatorFrameBytes(req: FastActuatorStepRequest): Uint8Array {
	if (req.rawFrameBytes !== undefined && req.rawFrameBytes.byteLength > 0) {
		return req.rawFrameBytes;
	}
	return req.somFrameBytes ?? new Uint8Array(0);
}

export function buildFastActuatorPrompt(req: FastActuatorStepRequest): string {
	return [
		`Objective: ${req.objective}`,
		`Completion criteria: ${req.completionCriteria}`,
		`Focused app: ${req.focusedAppId ?? "unknown"}`,
		`Output: ${req.outputId} (frameSeq=${req.frameSeq})`,
		`Text slots: ${req.availableTextSlotKeys.join(", ") || "none"}`,
		`Recent: ${req.recentStepDigests.slice(-3).join(" | ") || "none"}`,
		"Return JSON only:",
	].join("\n");
}

export function buildFastActuatorMessages(req: FastActuatorStepRequest): {
	readonly contextText: string;
	readonly frameBytes: Uint8Array;
	readonly messages: PluginModelCompleteRequest["messages"];
} {
	const frameBytes = selectActuatorFrameBytes(req);
	const hasImage = frameBytes.byteLength > 0;
	const contextText = buildFastActuatorPrompt(req);
	const messages: PluginModelCompleteRequest["messages"] = [
		{ content: FAST_ACTUATOR_SYSTEM_PROMPT, role: "system" },
		{
			content: hasImage
				? [
						{
							data: Buffer.from(frameBytes).toString("base64"),
							mimeType: req.imageMime,
							type: "image",
						},
						{ text: contextText, type: "text" },
					]
				: contextText,
			role: "user",
		},
	];
	return { contextText, frameBytes, messages };
}

export function estimateActuatorInputTokens(contextText: string, hasImage: boolean): number {
	return (hasImage ? ESTIMATED_IMAGE_TOKENS : 0) + Math.max(1, Math.ceil(contextText.length / 4));
}

export function formatActuatorActionDescription(verdict: FastActuatorVerdict): string {
	switch (verdict.op) {
		case "tap":
		case "double_tap":
		case "right_click":
			return `${verdict.op} @(${Math.round(verdict.x ?? 0)},${Math.round(verdict.y ?? 0)})`;
		case "scroll":
			return `scroll (${Math.round(verdict.dx ?? 0)},${Math.round(verdict.dy ?? 0)}) @(${Math.round(verdict.x ?? 500)},${Math.round(verdict.y ?? 500)})`;
		case "key":
			return `key ${verdict.chord ?? ""}`.trim();
		case "type_slot":
			return `type_slot ${verdict.slot ?? ""}`.trim();
		case "wait":
			return `wait ${verdict.ms ?? FAST_ACTUATOR_DEFAULT_WAIT_MS}ms`;
		default:
			return verdict.op;
	}
}

export function isEnterChord(chord: string | undefined): boolean {
	if (chord === undefined) return false;
	return canonicalizeKeyChord(chord).split("+").includes("enter");
}

export type CompiledActuatorChunk =
	| {
			readonly actionDescription: string;
			readonly chosenOptionId: string;
			readonly chunk: ActionChunk;
			readonly digest: string;
			readonly isEnterAction: boolean;
			readonly ok: true;
	  }
	| { readonly ok: false; readonly reason: string };

export function compileFastActuatorVerdictToChunk(input: {
	readonly observation: FastPathObservation;
	readonly spec: SubGoalSpec;
	readonly verdict: FastActuatorVerdict;
}): CompiledActuatorChunk {
	const { observation, spec, verdict } = input;
	let step: ActionStep;
	let resolvedTextSlots: Record<string, string> = {};
	let chosenOptionId = `actuator:${verdict.op}`;
	let digest: string = verdict.op;
	let isEnterAction = false;

	switch (verdict.op) {
		case "tap":
		case "double_tap":
		case "right_click": {
			const button =
				verdict.op === "double_tap" ? "double" : verdict.op === "right_click" ? "right" : "left";
			step = {
				button,
				op: "click",
				outputId: spec.outputId,
				point10k: [clampCoord10k(verdict.x ?? 0), clampCoord10k(verdict.y ?? 0)],
				requireCasLock: false,
			};
			digest = `${verdict.op}(${Math.round(verdict.x ?? 0)},${Math.round(verdict.y ?? 0)})`;
			break;
		}
		case "scroll": {
			step = {
				anchor10k: [clampCoord10k(verdict.x ?? 500), clampCoord10k(verdict.y ?? 500)],
				dx10k: clampDelta10k(verdict.dx ?? 0),
				dy10k: clampDelta10k(verdict.dy ?? 0),
				op: "scroll",
				outputId: spec.outputId,
			};
			digest = `scroll(${Math.round(verdict.dx ?? 0)},${Math.round(verdict.dy ?? 0)})`;
			break;
		}
		case "key": {
			const chord = verdict.chord;
			if (chord === undefined) return { ok: false, reason: "actuator_missing_key_chord" };
			isEnterAction = isEnterChord(chord);
			chosenOptionId = `actuator:key:${chord}`;
			step = { chord, op: "key", outputId: spec.outputId };
			digest = `key(${chord})`;
			break;
		}
		case "type_slot": {
			const slot = verdict.slot;
			if (slot === undefined) return { ok: false, reason: "actuator_missing_slot" };
			const slotValue = spec.textSlots[slot];
			if (!Object.hasOwn(spec.textSlots, slot) || slotValue === undefined) {
				return { ok: false, reason: `missing_text_slot:${slot}` };
			}
			resolvedTextSlots = { [slot]: slotValue };
			chosenOptionId = `actuator:type_slot:${slot}`;
			step = {
				clearFirst: false,
				method: "auto",
				op: "type_slot",
				outputId: spec.outputId,
				pasteChord: "auto",
				textSlotKey: slot,
			};
			digest = `type_slot(${slot})`;
			break;
		}
		case "wait": {
			const waitMs = verdict.ms ?? FAST_ACTUATOR_DEFAULT_WAIT_MS;
			step = {
				maxWaitMs: waitMs,
				op: "wait_settled",
				outputId: spec.outputId,
				quietDiffRatio: 0.0025,
			};
			digest = `wait(${waitMs}ms)`;
			break;
		}
		default:
			return { ok: false, reason: `non_actionable_op:${verdict.op}` };
	}

	const chunk = ActionChunkSchema.parse({
		abortOnStagnation: true,
		expectedFocusWindowHash: computeFocusWindowHash(observation),
		fence: spec.fence,
		outputFrame: observation.outputFrame,
		referenceFrameSeq: observation.frameSeq,
		resolvedCandidates: [],
		resolvedTextSlots,
		steps: [step],
	});
	return {
		actionDescription: formatActuatorActionDescription(verdict),
		chosenOptionId,
		chunk,
		digest,
		isEnterAction,
		ok: true,
	};
}
