import type {
	DeviceActionStep,
	DeviceTargetDescriptor,
	GroundAndActAction,
	NormalizedBounds,
} from "@tsukaima/contracts";
import type { PluginContext } from "@tsukaima/sdk";
import type {
	CloudGroundingOutcome,
	CloudPrecisionGroundingPorts,
	FullResFrameInput,
	GenericVlmLocalizationResponse,
} from "../cloud-precision-grounding.ts";
import type { PixelCropBounds } from "../decomposed-grounding.ts";
import { cropRgbaToNormalizedBounds, decodePngToRgba, encodeRgbaToPng } from "../som-renderer.ts";

export function groundingMeta(g: CloudGroundingOutcome) {
	return {
		...(g.confidence === undefined ? {} : { confidence: g.confidence }),
		...(g.provider === undefined ? {} : { provider: g.provider }),
		...(g.point1k === undefined ? {} : { resolvedPoint1k: g.point1k }),
		...(g.roiUsed === undefined ? {} : { roiUsed: g.roiUsed }),
		...(g.safetyDecision === undefined ? {} : { safetyDecision: g.safetyDecision }),
	};
}

export function defaultCropPngFrame(
	frame: FullResFrameInput,
	crop: PixelCropBounds,
): FullResFrameInput {
	const decoded = decodePngToRgba(new Uint8Array(Buffer.from(frame.base64Data, "base64")));
	if (decoded === undefined) return frame;
	const roi: NormalizedBounds = {
		height: Math.min(1_000, Math.max(1, (crop.height / decoded.height) * 1_000)),
		width: Math.min(1_000, Math.max(1, (crop.width / decoded.width) * 1_000)),
		x: Math.min(1_000, Math.max(0, (crop.x / decoded.width) * 1_000)),
		y: Math.min(1_000, Math.max(0, (crop.y / decoded.height) * 1_000)),
	};
	const cropped = cropRgbaToNormalizedBounds(decoded, roi);
	return {
		base64Data: Buffer.from(encodeRgbaToPng(cropped)).toString("base64"),
		heightPx: cropped.height,
		mimeType: "image/png",
		widthPx: cropped.width,
	};
}

export function parseVlmLocalizationJson(raw: string): GenericVlmLocalizationResponse {
	const trimmed = raw.trim();
	const candidate = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)?.[1]?.trim() ?? trimmed;
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		const start = candidate.indexOf("{");
		const end = candidate.lastIndexOf("}");
		if (start === -1 || end <= start) throw new Error("vlm_grounding_invalid_json");
		parsed = JSON.parse(candidate.slice(start, end + 1));
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new Error("vlm_grounding_invalid_payload");
	}
	const rec = parsed as Record<string, unknown>;
	const rawX = rec.x ?? rec.x1k;
	const rawY = rec.y ?? rec.y1k;
	if (typeof rawX !== "number" || !Number.isFinite(rawX)) {
		throw new Error("vlm_grounding_missing_x");
	}
	if (typeof rawY !== "number" || !Number.isFinite(rawY)) {
		throw new Error("vlm_grounding_missing_y");
	}
	const conf =
		typeof rec.confidence === "number" && Number.isFinite(rec.confidence)
			? Math.min(1, Math.max(0, rec.confidence))
			: 0.8;
	return {
		confidence: conf,
		x1k: Math.min(1_000, Math.max(0, rawX)),
		y1k: Math.min(1_000, Math.max(0, rawY)),
	};
}

export function compileGroundedStep(
	action: GroundAndActAction,
	point1k: { readonly x: number; readonly y: number },
	target: DeviceTargetDescriptor,
): DeviceActionStep {
	const hasTouch = target.capabilities.includes("touch");
	const preferTouch =
		target.platform === "android" || (hasTouch && !target.capabilities.includes("pointer"));
	const { x, y } = point1k;
	if (action === "hover") return { action: "move", kind: "pointer", x, y };
	if (action === "double_click") return { action: "double_click", kind: "pointer", x, y };
	if (action === "right_click") return { action: "right_click", kind: "pointer", x, y };
	if (action === "long_press") {
		return preferTouch || hasTouch
			? { action: "long_press", kind: "touch", x, y }
			: { action: "right_click", kind: "pointer", x, y };
	}
	if (action === "tap") {
		return preferTouch || hasTouch
			? { action: "tap", kind: "touch", x, y }
			: { action: "click", kind: "pointer", x, y };
	}
	return preferTouch
		? { action: "tap", kind: "touch", x, y }
		: { action: "click", kind: "pointer", x, y };
}

export function buildGroundingPorts(
	context: PluginContext,
	custom?: CloudPrecisionGroundingPorts,
): CloudPrecisionGroundingPorts {
	const defaultLocalize: NonNullable<CloudPrecisionGroundingPorts["genericVlmLocalize"]> = async (
		req,
	) => {
		const view = req.isZoomedCrop ? "a zoomed crop around the target" : "the full screenshot";
		const prompt = `Locate "${req.targetDescription}" in ${view}. Reply ONLY with JSON {"x":0..1000,"y":0..1000,"confidence":0..1} giving normalized [0, 1000] coordinates inside THIS image.`;
		const res = await context.models.complete({
			capability: "vision",
			input: "image",
			maxTokens: 96,
			messages: [
				{
					content: [
						{ text: prompt, type: "text" },
						{ data: req.frame.base64Data, mimeType: req.frame.mimeType, type: "image" },
					],
					role: "user",
				},
			],
			reasoning: "minimal",
			...(req.signal === undefined ? {} : { signal: req.signal }),
			temperature: 0,
		});
		return parseVlmLocalizationJson(res.text);
	};
	return {
		cropFrame: custom?.cropFrame ?? (async (src, crop) => defaultCropPngFrame(src, crop)),
		...(custom?.geminiComputerUse ? { geminiComputerUse: custom.geminiComputerUse } : {}),
		genericVlmLocalize: custom?.genericVlmLocalize ?? defaultLocalize,
	};
}
