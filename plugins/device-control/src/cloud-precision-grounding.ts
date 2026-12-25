/**
 * Cloud precision grounding router bridging Gemini Live's 768x768 1 FPS stream
 * with full-resolution cloud grounding (Gemini Computer Use primary + generic
 * multimodal LLM 2-stage coarse-to-fine ROI crop zoom fallback).
 *
 * Literature Basis:
 * - Gemini Computer Use (`https://aistudio.google.com/docs/computer-use`): full-res
 *   [0, 999] coordinate grounding with built-in `safety_decision`.
 * - DiMo-GUI (arXiv:2507.00008) & ScreenSeekeR (arXiv:2504.07981): training-free
 *   2-stage coarse-to-fine ROI zoom for generic multimodal LLMs.
 */
import type {
	GeminiSafetyDecision,
	GroundAndActCoarseHint,
	GroundingProvider,
	NormalizedBounds,
} from "@tsukaima/contracts";
import {
	computeCoarseRoiZoomPlan,
	normalizeGeminiCuCoord,
	projectTilePointToGlobal10k,
	type PixelCropBounds,
	type ViewportSizePx,
} from "./decomposed-grounding.ts";

export interface FullResFrameInput {
	readonly base64Data: string;
	readonly heightPx: number;
	readonly mimeType: string;
	readonly widthPx: number;
}

export interface GeminiComputerUseGroundingResponse {
	readonly confidence?: number | undefined;
	readonly reasoning?: string | undefined;
	readonly safetyDecision?: GeminiSafetyDecision | undefined;
	/** Normalized [0, 999] coordinate returned by Gemini Computer Use tool. */
	readonly x999: number;
	readonly y999: number;
}

export interface GenericVlmLocalizationResponse {
	readonly confidence: number;
	/** Normalized [0, 1000] coordinate within the provided full or cropped image. */
	readonly x1k: number;
	readonly y1k: number;
}

export interface CloudPrecisionGroundingPorts {
	/** Optional image cropper for Stage-2 ROI zoom on generic VLM fallback. */
	readonly cropFrame?: (
		frame: FullResFrameInput,
		crop: PixelCropBounds,
	) => Promise<FullResFrameInput>;
	/** Primary cloud grounder: Gemini Computer Use API (`[0, 999]` + `safety_decision`). */
	readonly geminiComputerUse?: (input: {
		readonly coarseHint?: GroundAndActCoarseHint | undefined;
		readonly frame: FullResFrameInput;
		readonly signal?: AbortSignal | undefined;
		readonly targetDescription: string;
	}) => Promise<GeminiComputerUseGroundingResponse>;
	/** Fallback cloud grounder: any generic multimodal LLM (`[0, 1000]` localization). */
	readonly genericVlmLocalize?: (input: {
		readonly frame: FullResFrameInput;
		readonly isZoomedCrop: boolean;
		readonly signal?: AbortSignal | undefined;
		readonly targetDescription: string;
	}) => Promise<GenericVlmLocalizationResponse>;
}

export interface CloudGroundingOutcome {
	readonly confidence?: number | undefined;
	readonly error?: string | undefined;
	readonly ok: boolean;
	readonly point10k?: readonly [number, number] | undefined;
	readonly point1k?: { readonly x: number; readonly y: number } | undefined;
	readonly provider?: GroundingProvider | undefined;
	readonly roiUsed?: NormalizedBounds | undefined;
	readonly safetyDecision?: GeminiSafetyDecision | undefined;
}

function tileBoundsToNorm1k(
	bounds10k: readonly [number, number, number, number],
): NormalizedBounds {
	const x = Math.round(bounds10k[0] / 10);
	const y = Math.round(bounds10k[1] / 10);
	const width = Math.max(1, Math.round((bounds10k[2] - bounds10k[0]) / 10));
	const height = Math.max(1, Math.round((bounds10k[3] - bounds10k[1]) / 10));
	return { height, width, x, y };
}

/**
 * Resolves a target description on a native full-resolution frame.
 * Prefers Gemini Computer Use when configured (enforcing fail-closed `safety_decision`),
 * falling back to 2-stage coarse-to-fine ROI crop zoom on a generic multimodal LLM.
 */
export async function resolveCloudPrecisionGrounding(input: {
	readonly coarseHint?: GroundAndActCoarseHint | undefined;
	readonly frame: FullResFrameInput;
	readonly minConfidence?: number | undefined;
	readonly ports: CloudPrecisionGroundingPorts;
	readonly signal?: AbortSignal | undefined;
	readonly targetDescription: string;
}): Promise<CloudGroundingOutcome> {
	const minConfidence = input.minConfidence ?? 0.65;

	// Path A: Gemini Computer Use primary
	if (input.ports.geminiComputerUse !== undefined) {
		try {
			const res = await input.ports.geminiComputerUse({
				coarseHint: input.coarseHint,
				frame: input.frame,
				signal: input.signal,
				targetDescription: input.targetDescription,
			});
			const xNorm = normalizeGeminiCuCoord(res.x999);
			const yNorm = normalizeGeminiCuCoord(res.y999);
			if (xNorm === undefined || yNorm === undefined) {
				return {
					error: "invalid_gemini_cu_coordinates",
					ok: false,
					provider: "gemini_computer_use",
				};
			}
			const safetyDecision = res.safetyDecision ?? "regular";
			if (safetyDecision === "require_confirmation" || safetyDecision === "blocked") {
				return {
					confidence: res.confidence,
					error: safetyDecision === "blocked" ? "safety_decision_blocked" : "confirmation_required",
					ok: false,
					point10k: [xNorm.norm10k, yNorm.norm10k],
					point1k: { x: xNorm.norm1k, y: yNorm.norm1k },
					provider: "gemini_computer_use",
					safetyDecision,
				};
			}
			const confidence = res.confidence ?? 0.9;
			if (confidence < minConfidence) {
				return {
					confidence,
					error: "low_grounding_confidence",
					ok: false,
					point10k: [xNorm.norm10k, yNorm.norm10k],
					point1k: { x: xNorm.norm1k, y: yNorm.norm1k },
					provider: "gemini_computer_use",
					safetyDecision,
				};
			}
			return {
				confidence,
				ok: true,
				point10k: [xNorm.norm10k, yNorm.norm10k],
				point1k: { x: xNorm.norm1k, y: yNorm.norm1k },
				provider: "gemini_computer_use",
				safetyDecision,
			};
		} catch (error) {
			if (input.signal?.aborted) throw error;
			if (input.ports.genericVlmLocalize === undefined) {
				return {
					error: error instanceof Error ? error.message : String(error),
					ok: false,
					provider: "gemini_computer_use",
				};
			}
			// Fall through to Path B generic VLM ROI zoom on transient Gemini CU error
		}
	}

	// Path B: Generic multimodal LLM 2-stage coarse-to-fine ROI crop zoom
	if (input.ports.genericVlmLocalize === undefined) {
		return { error: "no_cloud_grounder_configured", ok: false };
	}

	const viewport: ViewportSizePx = {
		heightPx: input.frame.heightPx,
		widthPx: input.frame.widthPx,
	};

	let coarseHint = input.coarseHint;
	if (coarseHint === undefined) {
		const stage1 = await input.ports.genericVlmLocalize({
			frame: input.frame,
			isZoomedCrop: false,
			signal: input.signal,
			targetDescription: input.targetDescription,
		});
		coarseHint = {
			x: Math.min(1_000, Math.max(0, stage1.x1k)),
			y: Math.min(1_000, Math.max(0, stage1.y1k)),
		};
	}

	const zoomTile = computeCoarseRoiZoomPlan(viewport, coarseHint);
	const roiUsed = tileBoundsToNorm1k(zoomTile.norm10kBounds);
	const stage2Frame =
		input.ports.cropFrame !== undefined
			? await input.ports.cropFrame(input.frame, zoomTile.pixelBounds)
			: input.frame;

	const stage2 = await input.ports.genericVlmLocalize({
		frame: stage2Frame,
		isZoomedCrop: input.ports.cropFrame !== undefined,
		signal: input.signal,
		targetDescription: input.targetDescription,
	});

	const local10k = {
		x: Math.min(10_000, Math.max(0, Math.round(stage2.x1k * 10))),
		y: Math.min(10_000, Math.max(0, Math.round(stage2.y1k * 10))),
	};
	const [gx10k, gy10k] =
		input.ports.cropFrame !== undefined
			? projectTilePointToGlobal10k(zoomTile, local10k)
			: ([local10k.x, local10k.y] as const);
	const point1k = {
		x: Math.round(gx10k / 10),
		y: Math.round(gy10k / 10),
	};

	if (stage2.confidence < minConfidence) {
		return {
			confidence: stage2.confidence,
			error: "low_grounding_confidence",
			ok: false,
			point10k: [gx10k, gy10k],
			point1k,
			provider: "vlm_roi_zoom",
			roiUsed,
		};
	}

	return {
		confidence: stage2.confidence,
		ok: true,
		point10k: [gx10k, gy10k],
		point1k,
		provider: "vlm_roi_zoom",
		roiUsed,
	};
}
