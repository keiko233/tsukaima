import type { DeviceUiNode, NormalizedBounds } from "@tsukaima/contracts";
import type { SomActionTrail } from "./action-trail.ts";
import { blendPixel, fillRect, type RgbaSurface } from "./som-draw-primitives.ts";
import { drawActionTrail } from "./som-trail-draw.ts";

export type { RgbaSurface } from "./som-draw-primitives.ts";

export interface SomOverlayOptions {
	readonly drawGrid?: boolean;
	readonly lastActionTrail?: SomActionTrail;
	readonly roi?: NormalizedBounds;
}

const FULL_FRAME_ROI: NormalizedBounds = { height: 1_000, width: 1_000, x: 0, y: 0 };

const GLYPHS_5X7: Readonly<Record<string, readonly number[]>> = {
	",": [0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00100, 0b01000],
	"#": [0b01010, 0b11111, 0b01010, 0b01010, 0b11111, 0b01010, 0b00000],
	"0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
	"1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
	"2": [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
	"3": [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
	"4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
	"5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
	"6": [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
	"7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
	"8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
	"9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
};

function resolveRoi(roi: NormalizedBounds | undefined): NormalizedBounds {
	if (
		roi === undefined ||
		!Number.isFinite(roi.x) ||
		!Number.isFinite(roi.y) ||
		!Number.isFinite(roi.width) ||
		!Number.isFinite(roi.height) ||
		roi.width <= 0 ||
		roi.height <= 0
	) {
		return FULL_FRAME_ROI;
	}
	const x = Math.min(1_000, Math.max(0, roi.x));
	const y = Math.min(1_000, Math.max(0, roi.y));
	const width = Math.min(1_000 - x, Math.max(1, roi.width));
	const height = Math.min(1_000 - y, Math.max(1, roi.height));
	if (width <= 0 || height <= 0) return FULL_FRAME_ROI;
	return { height, width, x, y };
}

function drawBadgeLabel(
	surface: RgbaSurface,
	text: string,
	anchorX: number,
	anchorY: number,
	scale: number,
	bg: readonly [number, number, number, number],
	fg: readonly [number, number, number],
): void {
	const pad = Math.max(2, scale);
	const glyphW = 5 * scale;
	const glyphH = 7 * scale;
	const gap = scale;
	const boxW = pad * 2 + text.length * glyphW + Math.max(0, text.length - 1) * gap;
	const boxH = pad * 2 + glyphH;
	const bx = Math.max(0, Math.min(surface.width - boxW, anchorX));
	const by = Math.max(0, Math.min(surface.height - boxH, anchorY));
	fillRect(surface, bx, by, boxW, boxH, bg[0], bg[1], bg[2], bg[3]);

	for (let i = 0; i < text.length; i += 1) {
		const glyph = GLYPHS_5X7[text[i] ?? ""];
		if (glyph === undefined) continue;
		const gx = bx + pad + i * (glyphW + gap);
		const gy = by + pad;
		for (let row = 0; row < 7; row += 1) {
			const mask = glyph[row] ?? 0;
			for (let col = 0; col < 5; col += 1) {
				if ((mask & (1 << (4 - col))) === 0) continue;
				fillRect(
					surface,
					gx + col * scale,
					gy + row * scale,
					scale,
					scale,
					fg[0],
					fg[1],
					fg[2],
					255,
				);
			}
		}
	}
}

function axisSteps(span: number): { readonly major: number; readonly minor: number } {
	if (span > 500) return { major: 200, minor: 100 };
	if (span >= 250) return { major: 100, minor: 50 };
	if (span >= 100) return { major: 50, minor: 25 };
	if (span >= 40) return { major: 20, minor: 10 };
	return { major: 10, minor: 5 };
}

function ticksInRoi(roi: NormalizedBounds, span: number, step: number): readonly number[] {
	const start = roi.x;
	const end = roi.x + span;
	const ticks: number[] = [];
	let value = Math.ceil((start - 1e-6) / step) * step;
	for (let guard = 0; guard < 256 && value <= end + 1e-6; guard += 1) {
		if (value > 1e-6 && value < 1_000 - 1e-6) {
			ticks.push(Math.round(value * 10) / 10);
		}
		value += step;
	}
	return ticks;
}

function globalToPixelX(value: number, surface: RgbaSurface, roi: NormalizedBounds): number {
	return Math.round(((value - roi.x) / roi.width) * Math.max(0, surface.width - 1));
}

function globalToPixelY(value: number, surface: RgbaSurface, roi: NormalizedBounds): number {
	return Math.round(((value - roi.y) / roi.height) * Math.max(0, surface.height - 1));
}

function drawGridAndTicks(
	surface: RgbaSurface,
	roi: NormalizedBounds,
	blind: boolean,
	fontScale: number,
): void {
	const xSteps = axisSteps(roi.width);
	const ySteps = axisSteps(roi.height);
	const xMajor = ticksInRoi(roi, roi.width, xSteps.major);
	const yMajor = ticksInRoi(roi, roi.height, ySteps.major);
	const xMinor = ticksInRoi(roi, roi.width, xSteps.minor).filter(
		(tick) => Math.abs(tick / xSteps.major - Math.round(tick / xSteps.major)) > 1e-6,
	);
	const yMinor = ticksInRoi(roi, roi.height, ySteps.minor).filter(
		(tick) => Math.abs(tick / ySteps.major - Math.round(tick / ySteps.major)) > 1e-6,
	);

	if (blind) {
		for (const tick of xMinor) {
			const gx = globalToPixelX(tick, surface, roi);
			for (let y = 0; y < surface.height; y += 1) {
				if (((y >> 2) & 1) === 0) blendPixel(surface, gx, y, 56, 189, 248, 70);
			}
		}
		for (const tick of yMinor) {
			const gy = globalToPixelY(tick, surface, roi);
			for (let x = 0; x < surface.width; x += 1) {
				if (((x >> 2) & 1) === 0) blendPixel(surface, x, gy, 56, 189, 248, 70);
			}
		}
	}

	for (const tick of xMajor) {
		const gx = globalToPixelX(tick, surface, roi);
		for (let y = 0; y < surface.height; y += 1) {
			if (((y >> 3) & 1) === 0) blendPixel(surface, gx, y, 56, 189, 248, blind ? 170 : 130);
		}
	}
	for (const tick of yMajor) {
		const gy = globalToPixelY(tick, surface, roi);
		for (let x = 0; x < surface.width; x += 1) {
			if (((x >> 3) & 1) === 0) blendPixel(surface, x, gy, 56, 189, 248, blind ? 170 : 130);
		}
	}

	const minorLen = Math.max(3, fontScale * 3);
	const majorLen = Math.max(5, fontScale * 4);
	for (const tick of [...xMinor, ...xMajor]) {
		const gx = globalToPixelX(tick, surface, roi);
		const len = xMajor.includes(tick) ? majorLen : minorLen;
		for (let y = 0; y < len; y += 1) {
			blendPixel(surface, gx, y, 125, 211, 252, 215);
			blendPixel(surface, gx, surface.height - 1 - y, 125, 211, 252, 215);
		}
	}
	for (const tick of [...yMinor, ...yMajor]) {
		const gy = globalToPixelY(tick, surface, roi);
		const len = yMajor.includes(tick) ? majorLen : minorLen;
		for (let x = 0; x < len; x += 1) {
			blendPixel(surface, x, gy, 125, 211, 252, 215);
			blendPixel(surface, surface.width - 1 - x, gy, 125, 211, 252, 215);
		}
	}

	for (const tick of xMajor) {
		const gx = globalToPixelX(tick, surface, roi);
		const label = String(Math.round(tick));
		drawBadgeLabel(surface, label, gx + 2, 2, fontScale, [15, 23, 42, 215], [125, 211, 252]);
	}
	for (const tick of yMajor) {
		const gy = globalToPixelY(tick, surface, roi);
		const label = String(Math.round(tick));
		drawBadgeLabel(surface, label, 2, gy + 2, fontScale, [15, 23, 42, 215], [125, 211, 252]);
	}

	if (!blind) return;
	const interiorX = xMajor.filter((tick) => {
		const fraction = (tick - roi.x) / roi.width;
		return fraction >= 0.1 && fraction <= 0.9;
	});
	const interiorY = yMajor.filter((tick) => {
		const fraction = (tick - roi.y) / roi.height;
		return fraction >= 0.1 && fraction <= 0.9;
	});
	for (const ty of interiorY) {
		const py = globalToPixelY(ty, surface, roi);
		for (const tx of interiorX) {
			const px = globalToPixelX(tx, surface, roi);
			drawBadgeLabel(
				surface,
				`${Math.round(tx)},${Math.round(ty)}`,
				px + 3,
				py + 3,
				fontScale,
				[8, 15, 28, 195],
				[186, 230, 253],
			);
		}
	}
}

function drawUiNodes(
	surface: RgbaSurface,
	nodes: readonly DeviceUiNode[],
	roi: NormalizedBounds,
	fontScale: number,
): void {
	const thickness = surface.width >= 960 ? 2 : 1;
	for (const node of nodes.slice(0, 80)) {
		const x0f = ((node.bounds.x - roi.x) / roi.width) * surface.width;
		const y0f = ((node.bounds.y - roi.y) / roi.height) * surface.height;
		const x1f = ((node.bounds.x + node.bounds.width - roi.x) / roi.width) * surface.width;
		const y1f = ((node.bounds.y + node.bounds.height - roi.y) / roi.height) * surface.height;
		if (x1f <= 0 || y1f <= 0 || x0f >= surface.width || y0f >= surface.height) continue;
		const left = Math.max(0, Math.min(surface.width - 1, Math.round(x0f)));
		const top = Math.max(0, Math.min(surface.height - 1, Math.round(y0f)));
		const right = Math.max(left + 1, Math.min(surface.width, Math.round(x1f)));
		const bottom = Math.max(top + 1, Math.min(surface.height, Math.round(y1f)));
		const boxW = Math.max(4, right - left);
		const boxH = Math.max(4, bottom - top);
		const color: readonly [number, number, number] = node.interactive
			? [16, 185, 129]
			: [245, 158, 11];

		fillRect(surface, left, top, boxW, thickness, color[0], color[1], color[2], 225);
		fillRect(
			surface,
			left,
			Math.max(0, top + boxH - thickness),
			boxW,
			thickness,
			color[0],
			color[1],
			color[2],
			225,
		);
		fillRect(surface, left, top, thickness, boxH, color[0], color[1], color[2], 225);
		fillRect(
			surface,
			Math.max(0, left + boxW - thickness),
			top,
			thickness,
			boxH,
			color[0],
			color[1],
			color[2],
			225,
		);
		drawBadgeLabel(
			surface,
			node.ref,
			left,
			Math.max(0, top - (7 * fontScale + fontScale * 2)),
			fontScale,
			[color[0], color[1], color[2], 235],
			[255, 255, 255],
		);
	}
}

export function drawSomOverlay(
	surface: RgbaSurface,
	uiNodes?: readonly DeviceUiNode[],
	options: SomOverlayOptions = {},
): void {
	const roi = resolveRoi(options.roi);
	const fontScale = surface.width >= 960 ? 2 : 1;
	if (options.drawGrid !== false) {
		const blind = uiNodes === undefined || uiNodes.length === 0;
		drawGridAndTicks(surface, roi, blind, fontScale);
		if (!blind) drawUiNodes(surface, uiNodes, roi, fontScale);
	}
	if (options.lastActionTrail !== undefined) {
		drawActionTrail(surface, options.lastActionTrail, roi);
	}
}
