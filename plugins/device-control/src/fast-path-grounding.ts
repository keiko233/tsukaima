import { createHash } from "node:crypto";
import {
	CandidateElementSchema,
	MAX_CANDIDATE_ELEMENTS,
	NormRect10kSchema,
	OutputCoordinateFrameSchema,
	RiskTagSchema,
	canonicalizeKeyToken,
	formatCandidateId,
	normalizedBoundsToRect10k,
	rect10kCenter,
	type ActionChunk,
	type ActionStep,
	type CandidateElement,
	type DeviceActionStep,
	type DeviceObservationResult,
	type DevicePlatform,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
	type FastPathExitReason,
	type GroundingSource,
	type NormRect10k,
	type OutputCoordinateFrame,
	type RiskTag,
} from "@tsukaima/contracts";
import { z } from "zod";
import type { RgbaSurface } from "./som-renderer.ts";

const GRID_COLS = 15;
const GRID_ROWS = 10;

export const DEFAULT_GROUNDING_ORDER: readonly GroundingSource[] = [
	"hotspot_template",
	"android_uiautomator",
	"atspi",
	"dom",
	"grid_15x10",
];

export const HotspotTemplateCandidateSchema = z.object({
	bbox10k: NormRect10kSchema,
	label: z.string().trim().min(1).max(160),
	role: z.string().trim().min(1).max(64).default("hotspot"),
	suspectRiskTags: z.array(RiskTagSchema).max(6).optional(),
});
export type HotspotTemplateCandidate = z.infer<typeof HotspotTemplateCandidateSchema>;

const RISK_PATTERNS: ReadonlyArray<readonly [RiskTag, RegExp]> = [
	[
		"destructive_verb",
		/\b(?:delete|remove|erase|destroy|wipe|purge|format|uninstall|terminate|revoke|deactivate|reset)\b|删除|移除|清空|卸载|格式化|注销|销毁|重置/iu,
	],
	[
		"financial_commit",
		/\b(?:pay|purchase|buy|checkout|subscribe|donate|transfer|wire|withdraw|deposit|billing|place\s+order)\b|支付|付款|购买|下单|结账|转账|充值|订阅|扣款/iu,
	],
	[
		"external_send",
		/\b(?:send|post|publish|reply|forward|broadcast|share|tweet|upload|invite)\b|发送|发布|转发|群发|分享|上传/iu,
	],
	[
		"privilege_grant",
		/\b(?:allow|grant|authorize|approve|authenticate|sudo|root|admin|permission|trust|install)\b|允许|授权|批准|权限|信任/iu,
	],
];

const ANDROID_ARROW_KEYS: Readonly<Record<string, string>> = {
	arrowdown: "down",
	arrowleft: "left",
	arrowright: "right",
	arrowup: "up",
	esc: "escape",
	pagedown: "page_down",
	pageup: "page_up",
};

function toNorm1k(coord10k: number): number {
	return Math.min(1_000, Math.max(0, Math.round(coord10k) / 10));
}

export function inferSuspectRiskTags(rawText: string): RiskTag[] {
	const trimmed = rawText.trim();
	if (trimmed.length === 0) return [];
	const tags: RiskTag[] = [];
	for (const [tag, regex] of RISK_PATTERNS) {
		if (regex.test(trimmed)) tags.push(tag);
	}
	return tags;
}

export function computePatchDhash64(surface: RgbaSurface, bbox10k: NormRect10k): string {
	const px0 = (bbox10k[0] / 10_000) * surface.width;
	const py0 = (bbox10k[1] / 10_000) * surface.height;
	const px1 = Math.max(px0 + 1, (bbox10k[2] / 10_000) * surface.width);
	const py1 = Math.max(py0 + 1, (bbox10k[3] / 10_000) * surface.height);
	const spanX = px1 - px0;
	const spanY = py1 - py0;
	let hash = 0n;
	const rowLuma = new Int32Array(9);

	for (let row = 0; row < 8; row += 1) {
		const sy = Math.min(
			surface.height - 1,
			Math.max(0, Math.floor(py0 + ((row + 0.5) / 8) * spanY)),
		);
		for (let col = 0; col < 9; col += 1) {
			const sx = Math.min(
				surface.width - 1,
				Math.max(0, Math.floor(px0 + ((col + 0.5) / 9) * spanX)),
			);
			const idx = (sy * surface.width + sx) * 4;
			const r = surface.data[idx] ?? 0;
			const g = surface.data[idx + 1] ?? 0;
			const b = surface.data[idx + 2] ?? 0;
			rowLuma[col] = (77 * r + 150 * g + 29 * b) >> 8;
		}
		for (let col = 0; col < 8; col += 1) {
			const bit = (rowLuma[col] ?? 0) > (rowLuma[col + 1] ?? 0) ? 1n : 0n;
			hash = (hash << 1n) | bit;
		}
	}
	return hash.toString(16).padStart(16, "0");
}

function computeFallbackPatchHash64(seed: string): string {
	return createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function normalizeCandidateRole(rawRole: string): string {
	const stripped = rawRole
		.trim()
		.replace(/^android\.(?:widget|view|webkit)\./iu, "")
		.replace(/^androidx\.[A-Za-z0-9_.]+\./iu, "");
	return (stripped.length > 0 ? stripped : "element").slice(0, 64);
}

function extractNodeLabel(node: DeviceUiNode): string {
	const raw =
		node.label?.trim() ||
		node.contentDescription?.trim() ||
		(node.password === true ? "" : node.value?.trim()) ||
		node.resourceId?.split("/").pop()?.trim() ||
		"";
	return raw.slice(0, 160);
}

function isUsableUiNode(node: DeviceUiNode): boolean {
	if (node.bounds.width <= 0 || node.bounds.height <= 0) return false;
	return (
		node.interactive ||
		Boolean(node.label?.trim() || node.contentDescription?.trim() || node.value?.trim())
	);
}

export function buildOutputCoordinateFrame(
	observation: DeviceObservationResult,
	outputId: string,
	topologyVersion: number,
): OutputCoordinateFrame {
	const physW = observation.frame?.width ?? observation.resolution.width;
	const physH = observation.frame?.height ?? observation.resolution.height;
	const logW = observation.resolution.width;
	const logH = observation.resolution.height;
	const scaleMilli = Math.min(
		8_000,
		Math.max(250, Math.round((physW / Math.max(1, logW)) * 1_000)),
	);
	return OutputCoordinateFrameSchema.parse({
		logicalInjectSize: { height: logH, width: logW },
		outputId,
		physicalCaptureSize: { height: physH, width: physW },
		scaleMilli,
		topologyVersion,
		transformRot: 0,
	});
}

export function buildCandidatesForObservation(options: {
	readonly groundingOrder: readonly GroundingSource[];
	readonly hotspotTemplates: readonly HotspotTemplateCandidate[];
	readonly observation: DeviceObservationResult;
	readonly outputId: string;
	readonly platform: DevicePlatform;
	readonly rgbaSurface: RgbaSurface | undefined;
}): CandidateElement[] {
	const { groundingOrder, hotspotTemplates, observation, outputId, platform, rgbaSurface } =
		options;
	const out: CandidateElement[] = [];
	const usableNodes = (observation.uiNodes ?? []).filter(isUsableUiNode);
	const frameSeed = observation.frame?.base64Data.slice(0, 64) ?? String(observation.capturedAtMs);
	let uiNodesConsumed = false;

	const patchHashFor = (bbox10k: NormRect10k, role: string, label: string): string =>
		rgbaSurface !== undefined
			? computePatchDhash64(rgbaSurface, bbox10k)
			: computeFallbackPatchHash64(
					`${observation.targetId}:${outputId}:${bbox10k.join(",")}:${role}:${label}:${frameSeed}`,
				);

	const appendUiNodesWithSource = (source: GroundingSource): void => {
		if (uiNodesConsumed || usableNodes.length === 0) return;
		uiNodesConsumed = true;
		for (const node of usableNodes) {
			if (out.length >= MAX_CANDIDATE_ELEMENTS) break;
			const bbox10k = normalizedBoundsToRect10k(node.bounds);
			const label = extractNodeLabel(node);
			const role = normalizeCandidateRole(node.role);
			const riskText = [node.label, node.contentDescription, node.value, node.resourceId]
				.filter((part): part is string => typeof part === "string" && part.length > 0)
				.join(" ");
			const semanticUid = (node.resourceId ? `${node.ref}:${node.resourceId}` : node.ref).slice(
				0,
				160,
			);
			out.push(
				CandidateElementSchema.parse({
					bbox10k,
					id: formatCandidateId(out.length + 1),
					label,
					outputId,
					patchDhash64: patchHashFor(bbox10k, role, label),
					role,
					semanticNodeUid: semanticUid,
					source,
					suspectRiskTags: inferSuspectRiskTags(riskText),
				}),
			);
		}
	};

	for (const source of groundingOrder) {
		if (out.length >= MAX_CANDIDATE_ELEMENTS) break;
		if (source === "hotspot_template") {
			for (const tpl of hotspotTemplates) {
				if (out.length >= MAX_CANDIDATE_ELEMENTS) break;
				const role = normalizeCandidateRole(tpl.role);
				const label = tpl.label.slice(0, 160);
				out.push(
					CandidateElementSchema.parse({
						bbox10k: tpl.bbox10k,
						id: formatCandidateId(out.length + 1),
						label,
						outputId,
						patchDhash64: patchHashFor(tpl.bbox10k, role, label),
						role,
						source: "hotspot_template",
						suspectRiskTags: tpl.suspectRiskTags ?? inferSuspectRiskTags(label),
					}),
				);
			}
		} else if (source === "android_uiautomator") {
			if (platform === "android" || !groundingOrder.includes("atspi")) {
				appendUiNodesWithSource("android_uiautomator");
			}
		} else if (source === "atspi" || source === "dom") {
			if (platform !== "android" || !groundingOrder.includes("android_uiautomator")) {
				appendUiNodesWithSource(source);
			}
		} else if (source === "grid_15x10" && out.length === 0) {
			for (let row = 0; row < GRID_ROWS; row += 1) {
				const yMin = Math.round((row * 10_000) / GRID_ROWS);
				const yMax = Math.round(((row + 1) * 10_000) / GRID_ROWS);
				for (let col = 0; col < GRID_COLS; col += 1) {
					if (out.length >= MAX_CANDIDATE_ELEMENTS) break;
					const xMin = Math.round((col * 10_000) / GRID_COLS);
					const xMax = Math.round(((col + 1) * 10_000) / GRID_COLS);
					const bbox10k: NormRect10k = [xMin, yMin, xMax, yMax];
					const label = `Grid R${row + 1}C${col + 1}`;
					out.push(
						CandidateElementSchema.parse({
							bbox10k,
							id: formatCandidateId(out.length + 1),
							label,
							outputId,
							patchDhash64: patchHashFor(bbox10k, "grid_cell", label),
							role: "grid_cell",
							source: "grid_15x10",
							suspectRiskTags: [],
						}),
					);
				}
			}
		}
	}

	return out;
}

export function translateSingleActionStep(
	step: Exclude<ActionStep, { op: "wait_settled" }>,
	chunk: ActionChunk,
	cachedCandidates: readonly CandidateElement[] | undefined,
	target: DeviceTargetDescriptor,
):
	| { readonly ok: true; readonly steps: DeviceActionStep[] }
	| { readonly abortedReason: FastPathExitReason; readonly detail: string; readonly ok: false } {
	const touchOnly =
		!target.capabilities.includes("pointer") && target.capabilities.includes("touch");

	switch (step.op) {
		case "click": {
			let pt10k = step.point10k;
			if (step.targetId !== undefined) {
				const candidate =
					chunk.resolvedCandidates.find((c) => c.id === step.targetId) ??
					cachedCandidates?.find((c) => c.id === step.targetId);
				if (candidate === undefined) {
					return {
						abortedReason: "CAS_FRAME_DRIFT_ABORT",
						detail: `candidate_not_found:${step.targetId}`,
						ok: false,
					};
				}
				pt10k = pt10k ?? rect10kCenter(candidate.bbox10k);
			}
			if (pt10k === undefined) {
				return {
					abortedReason: "LOW_CONFIDENCE_ESCALATE",
					detail: "click_missing_coordinates",
					ok: false,
				};
			}
			const x = toNorm1k(pt10k[0]);
			const y = toNorm1k(pt10k[1]);
			if (touchOnly) {
				if (step.button === "right") {
					return {
						ok: true,
						steps: [{ action: "long_press", durationMs: 650, kind: "touch", x, y }],
					};
				}
				if (step.button === "double") {
					return {
						ok: true,
						steps: [
							{ action: "tap", kind: "touch", x, y },
							{ action: "tap", kind: "touch", x, y },
						],
					};
				}
				return { ok: true, steps: [{ action: "tap", kind: "touch", x, y }] };
			}
			const action =
				step.button === "double"
					? "double_click"
					: step.button === "right"
						? "right_click"
						: "click";
			return { ok: true, steps: [{ action, kind: "pointer", x, y }] };
		}
		case "type_slot": {
			const text = chunk.resolvedTextSlots[step.textSlotKey];
			if (text === undefined) {
				return {
					abortedReason: "LOW_CONFIDENCE_ESCALATE",
					detail: `missing_text_slot:${step.textSlotKey}`,
					ok: false,
				};
			}
			const steps: DeviceActionStep[] = [];
			if (step.clearFirst) {
				steps.push(
					{ action: "hotkey", keys: ["ctrl", "a"], kind: "keyboard" },
					{ action: "press", key: "backspace", kind: "keyboard" },
				);
			}
			if (step.method === "clipboard" && target.capabilities.includes("system")) {
				steps.push(
					{ action: "clipboard_set", kind: "system", target: text },
					{
						action: "hotkey",
						keys: step.pasteChord === "ctrl+shift+v" ? ["ctrl", "shift", "v"] : ["ctrl", "v"],
						kind: "keyboard",
					},
				);
			} else if (text.length > 0) {
				steps.push({ action: "type_text", kind: "keyboard", text });
			}
			return { ok: true, steps };
		}
		case "key": {
			const tokens = step.chord
				.split("+")
				.map((part) => {
					const canon = canonicalizeKeyToken(part);
					return target.platform === "android" ? (ANDROID_ARROW_KEYS[canon] ?? canon) : canon;
				})
				.filter(Boolean);
			if (tokens.length === 1) {
				const key = tokens[0]!;
				if (
					target.platform === "android" &&
					key === "back" &&
					target.capabilities.includes("system")
				) {
					return { ok: true, steps: [{ action: "back", kind: "system" }] };
				}
				return { ok: true, steps: [{ action: "press", key, kind: "keyboard" }] };
			}
			return { ok: true, steps: [{ action: "hotkey", keys: tokens, kind: "keyboard" }] };
		}
		case "scroll": {
			const x = toNorm1k(step.anchor10k[0]);
			const y = toNorm1k(step.anchor10k[1]);
			if (touchOnly || (target.platform === "android" && step.dx10k !== 0 && step.dy10k === 0)) {
				const toX = Math.min(1_000, Math.max(0, Math.round((x - step.dx10k / 10) * 10) / 10));
				const toY = Math.min(1_000, Math.max(0, Math.round((y - step.dy10k / 10) * 10) / 10));
				return {
					ok: true,
					steps: [{ action: "swipe", durationMs: 220, kind: "touch", toX, toY, x, y }],
				};
			}
			const deltaY = Math.max(-5_000, Math.min(5_000, Math.round(step.dy10k / 10)));
			return { ok: true, steps: [{ action: "scroll", deltaY, kind: "pointer", x, y }] };
		}
	}
}
