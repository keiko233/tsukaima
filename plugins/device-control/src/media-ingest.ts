import {
	normalizedBoundsCenter,
	type DeviceActionStep,
	type DeviceObservationResult,
	type DeviceResolution,
	type DeviceUiNode,
	type NormalizedBounds,
} from "@tsukaima/contracts";
import type { PluginContext, PluginMediaRecord, ToolResult } from "@tsukaima/sdk";
import type { SomActionTrail } from "./action-trail.ts";
import { renderSomAndScaleFrame } from "./som-renderer.ts";

export interface IngestObservationOptions {
	readonly jpegQuality?: number;
	readonly lastActionTrail?: SomActionTrail;
	readonly maxInlineWidth?: number;
	readonly preferInlineJpeg?: boolean;
	readonly roi?: NormalizedBounds;
	readonly somGrid?: boolean;
	readonly targetResolution?: DeviceResolution;
}

const DEFAULT_LLM_MAX_WIDTH = 1_280;
const FALLBACK_INLINE_MAX_WIDTH = 800;
const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const INLINE_JPEG_THRESHOLD_BYTES = 256 * 1024;
const DEFAULT_INLINE_JPEG_QUALITY = 84;
const INLINE_JPEG_FALLBACK_QUALITIES = [70, 60] as const;

export function formatCompactUiTree(nodes: readonly DeviceUiNode[]): string {
	if (nodes.length === 0) return "(no accessibility/UI nodes extracted)";
	return nodes
		.map((node) => {
			const indent =
				node.depth !== undefined && node.depth > 0 ? "  ".repeat(Math.min(6, node.depth)) : "";
			const center = normalizedBoundsCenter(node.bounds);
			const label =
				node.label !== undefined && node.label.trim().length > 0
					? ` "${node.label.replaceAll('"', '\\"')}"`
					: "";
			const desc =
				node.contentDescription !== undefined && node.contentDescription.trim().length > 0
					? ` desc="${node.contentDescription.replaceAll('"', '\\"')}"`
					: "";
			const value =
				node.value !== undefined && node.value.trim().length > 0
					? ` val="${node.password === true ? "***" : node.value.replaceAll('"', '\\"')}"`
					: "";
			const resId =
				node.resourceId !== undefined && node.resourceId.trim().length > 0
					? ` id="${node.resourceId}"`
					: "";
			const flags = [
				node.interactive ? "interactive" : undefined,
				node.editable === true ? "editable" : undefined,
				node.scrollable === true ? "scrollable" : undefined,
				node.checked === true ? "checked" : node.checkable === true ? "unchecked" : undefined,
				node.selected === true ? "selected" : undefined,
				node.focused === true ? "focused" : undefined,
				node.enabled === false ? "disabled" : undefined,
			]
				.filter((flag): flag is string => flag !== undefined)
				.join(",");
			const actions =
				node.actions !== undefined && node.actions.length > 0
					? ` actions=${node.actions.join("|")}`
					: "";
			return `${indent}[${node.ref} ${node.role}${label}${desc}${value}${resId} (${center.x},${center.y}) bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width}x${node.bounds.height}${flags.length > 0 ? ` ${flags}` : ""}${actions}]`;
		})
		.join("\n");
}

export function resolveActionStepsWithSnapshot(
	steps: readonly DeviceActionStep[],
	cachedNodes: readonly DeviceUiNode[] | undefined,
): { readonly error?: string; readonly steps: DeviceActionStep[] } {
	if (cachedNodes === undefined || cachedNodes.length === 0) {
		const missing = steps.find(
			(step) =>
				(step.kind === "pointer" || step.kind === "touch") &&
				step.action !== "path" &&
				step.targetRef !== undefined &&
				(step.x === undefined || step.y === undefined),
		);
		if (missing !== undefined && (missing.kind === "pointer" || missing.kind === "touch")) {
			return {
				error: `target_ref_unavailable:${missing.targetRef}`,
				steps: [...steps],
			};
		}
		return { steps: [...steps] };
	}
	const byRef = new Map(cachedNodes.map((node) => [node.ref, node]));
	const resolved: DeviceActionStep[] = [];
	for (const step of steps) {
		if ((step.kind === "pointer" || step.kind === "touch") && step.action === "path") {
			resolved.push(step);
			continue;
		}
		if (
			(step.kind === "pointer" || step.kind === "touch") &&
			step.targetRef !== undefined &&
			(step.x === undefined || step.y === undefined)
		) {
			const node = byRef.get(step.targetRef);
			if (node === undefined) {
				return { error: `target_ref_not_found:${step.targetRef}`, steps: [] };
			}
			const center = normalizedBoundsCenter(node.bounds);
			resolved.push({
				...step,
				x: step.x ?? center.x,
				y: step.y ?? center.y,
			});
			continue;
		}
		if (step.kind === "a11y" && step.targetRef !== undefined && !byRef.has(step.targetRef)) {
			return { error: `target_ref_not_found:${step.targetRef}`, steps: [] };
		}
		resolved.push(step);
	}
	return { steps: resolved };
}

function encodePngAsJpeg(
	bytes: Uint8Array,
	width: number,
	height: number,
	quality: number,
	maxWidth?: number,
): { readonly bytes: Uint8Array; readonly height: number; readonly width: number } | undefined {
	const rendered = renderSomAndScaleFrame(
		{
			bytes,
			...(maxWidth === undefined ? {} : { maxWidth }),
			jpegQuality: quality,
			mimeType: "image/png",
			outputMimeType: "image/jpeg",
			somGrid: false,
		},
		{ height, width },
	);
	if (rendered.mimeType !== "image/jpeg") return undefined;
	return rendered;
}

export async function ingestObservationResult(
	context: PluginContext,
	observation: DeviceObservationResult,
	includeInlineImage: boolean,
	conversationId?: string,
	options: IngestObservationOptions = {},
): Promise<{ readonly mediaRecord?: PluginMediaRecord; readonly toolResult: ToolResult }> {
	let mediaRecord: PluginMediaRecord | undefined;
	const scopedConversationId =
		conversationId !== undefined && conversationId.trim().length > 0
			? conversationId.trim()
			: undefined;

	let effectiveFrame = observation.frame;
	let effectiveBytes: Uint8Array | undefined;
	let drewSomOverlay = false;
	if (observation.frame !== undefined) {
		const rawBytes = new Uint8Array(Buffer.from(observation.frame.base64Data, "base64"));
		const wantSom = options.somGrid ?? true;
		const maxWidth = options.maxInlineWidth ?? DEFAULT_LLM_MAX_WIDTH;
		const shouldDrawSom = wantSom && observation.frame.somAnnotated !== true;
		const roiNeedsServerCrop =
			options.roi !== undefined &&
			options.roi.width > 0 &&
			options.roi.height > 0 &&
			(options.roi.width < 999 || options.roi.height < 999) &&
			options.targetResolution !== undefined &&
			observation.frame.width === options.targetResolution.width &&
			observation.frame.height === options.targetResolution.height;
		const rendered = renderSomAndScaleFrame(
			{
				bytes: rawBytes,
				...(roiNeedsServerCrop ? { cropToRoi: true } : {}),
				...(options.jpegQuality === undefined ? {} : { jpegQuality: options.jpegQuality }),
				...(options.lastActionTrail === undefined
					? {}
					: { lastActionTrail: options.lastActionTrail }),
				maxWidth,
				mimeType: observation.frame.mimeType,
				...(options.roi === undefined ? {} : { roi: options.roi }),
				somGrid: shouldDrawSom,
				...(observation.uiNodes === undefined ? {} : { uiNodes: observation.uiNodes }),
			},
			{ height: observation.frame.height, width: observation.frame.width },
		);
		effectiveBytes = rendered.bytes;
		drewSomOverlay = rendered.somAnnotated;
		if (rendered.bytes !== rawBytes || rendered.somAnnotated || roiNeedsServerCrop) {
			effectiveFrame = {
				base64Data: Buffer.from(rendered.bytes).toString("base64"),
				height: rendered.height,
				mimeType: rendered.mimeType,
				somAnnotated: observation.frame.somAnnotated === true || rendered.somAnnotated,
				width: rendered.width,
			};
		}
	}

	if (effectiveFrame !== undefined && effectiveBytes !== undefined && context.media !== undefined) {
		try {
			mediaRecord = await context.media.store({
				bytes: effectiveBytes,
				height: effectiveFrame.height,
				kind: "image",
				metadata: {
					capturedAtMs: observation.capturedAtMs,
					...(scopedConversationId === undefined
						? {}
						: {
								conversationId: scopedConversationId,
								conversationIds: [scopedConversationId],
							}),
					somAnnotated: effectiveFrame.somAnnotated === true,
					targetId: observation.targetId,
				},
				mimeType: effectiveFrame.mimeType,
				origin: {
					conversationId: scopedConversationId,
					origin: "device_screenshot",
					parameters: {
						capturedAtMs: observation.capturedAtMs,
						height: effectiveFrame.height,
						somAnnotated: effectiveFrame.somAnnotated === true,
						targetId: observation.targetId,
						width: effectiveFrame.width,
					},
				},
				source: "generated",
				width: effectiveFrame.width,
			});
		} catch (error) {
			context.logger.warn("failed to persist device frame into MediaStore", {
				error: error instanceof Error ? error.message : String(error),
				targetId: observation.targetId,
			});
		}
	}

	const appText =
		observation.activeApp === undefined
			? "unknown"
			: [
					observation.activeApp.title,
					observation.activeApp.packageName,
					observation.activeApp.appId,
				]
					.filter((item): item is string => typeof item === "string" && item.length > 0)
					.join(" / ") || "unknown";
	const compactTree =
		observation.compactTree ??
		(observation.uiNodes === undefined ? undefined : formatCompactUiTree(observation.uiNodes));
	const summaryLines = [
		`Target: ${observation.targetId} (${observation.resolution.width}x${observation.resolution.height})`,
		`Active app: ${appText}`,
		...(mediaRecord === undefined
			? []
			: [
					`Frame stored: [image mediaId=${mediaRecord.id}] (${mediaRecord.mimeType}, ${mediaRecord.sizeBytes} bytes${effectiveFrame?.somAnnotated === true ? ", SoM [0..1000] grid" : ""})`,
				]),
		...(effectiveFrame === undefined && observation.frameUnavailableReason !== undefined
			? [`Frame unavailable: ${observation.frameUnavailableReason}`]
			: []),
		...(observation.uiTreeSkippedReason === undefined
			? []
			: [`UI tree note: ${observation.uiTreeSkippedReason}`]),
		...(options.roi === undefined
			? []
			: [
					`ROI zoom: global x=${Math.round(options.roi.x)}..${Math.round(options.roi.x + options.roi.width)}, y=${Math.round(options.roi.y)}..${Math.round(options.roi.y + options.roi.height)} (grid numbers remain full-screen [0..1000]).`,
				]),
		"Coordinates: normalized [0, 1000] x [0, 1000] matching the SoM grid numbers on the image (never use raw image pixel dimensions as coordinates; pass roi to device_observe to zoom into small targets).",
		...(compactTree === undefined ? [] : ["UI hierarchy:", compactTree]),
	];

	let inlineFrame = includeInlineImage ? effectiveFrame : undefined;
	if (inlineFrame !== undefined && effectiveBytes !== undefined) {
		const preferInlineJpeg = options.preferInlineJpeg !== false;
		const jpegQuality = options.jpegQuality ?? DEFAULT_INLINE_JPEG_QUALITY;
		const shouldEncodeJpeg =
			preferInlineJpeg &&
			effectiveFrame?.mimeType === "image/png" &&
			(effectiveBytes.byteLength > INLINE_JPEG_THRESHOLD_BYTES || drewSomOverlay);
		let inlineBytes = effectiveBytes;

		if (shouldEncodeJpeg) {
			const qualities = [jpegQuality, ...INLINE_JPEG_FALLBACK_QUALITIES];
			let encoded:
				| { readonly bytes: Uint8Array; readonly height: number; readonly width: number }
				| undefined;
			for (const quality of qualities) {
				const attempt = encodePngAsJpeg(
					effectiveBytes,
					inlineFrame.width,
					inlineFrame.height,
					quality,
				);
				if (attempt === undefined) break;
				if (encoded === undefined || attempt.bytes.byteLength < encoded.bytes.byteLength) {
					encoded = attempt;
				}
				if (attempt.bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) break;
			}
			if (
				encoded !== undefined &&
				encoded.bytes.byteLength > MAX_INLINE_IMAGE_BYTES &&
				inlineFrame.width > FALLBACK_INLINE_MAX_WIDTH
			) {
				const compact = encodePngAsJpeg(
					effectiveBytes,
					inlineFrame.width,
					inlineFrame.height,
					jpegQuality,
					FALLBACK_INLINE_MAX_WIDTH,
				);
				if (compact !== undefined && compact.bytes.byteLength < encoded.bytes.byteLength) {
					encoded = compact;
				}
			}
			if (encoded !== undefined) {
				inlineBytes = encoded.bytes;
				inlineFrame = {
					...inlineFrame,
					base64Data: Buffer.from(encoded.bytes).toString("base64"),
					height: encoded.height,
					mimeType: "image/jpeg",
					width: encoded.width,
				};
			}
		}

		if (
			inlineFrame.mimeType === "image/png" &&
			inlineBytes.byteLength > MAX_INLINE_IMAGE_BYTES &&
			inlineFrame.width > FALLBACK_INLINE_MAX_WIDTH
		) {
			const compact = renderSomAndScaleFrame(
				{
					bytes: inlineBytes,
					maxWidth: FALLBACK_INLINE_MAX_WIDTH,
					mimeType: inlineFrame.mimeType,
					somGrid: false,
				},
				{ height: inlineFrame.height, width: inlineFrame.width },
			);
			if (compact.bytes.byteLength < inlineBytes.byteLength) {
				inlineFrame = {
					...inlineFrame,
					base64Data: Buffer.from(compact.bytes).toString("base64"),
					height: compact.height,
					mimeType: compact.mimeType,
					width: compact.width,
				};
			}
		}
	}

	const toolResult: ToolResult = {
		content: [{ text: summaryLines.join("\n"), type: "text" }],
		...(inlineFrame !== undefined
			? {
					images: [
						{
							data: inlineFrame.base64Data,
							mimeType: inlineFrame.mimeType,
						},
					],
				}
			: {}),
	};
	return { ...(mediaRecord === undefined ? {} : { mediaRecord }), toolResult };
}
