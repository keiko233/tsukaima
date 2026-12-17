import type { NormalizedBounds } from "@tsukaima/contracts";
import type { SomActionTrail, SomActionTrailPoint } from "./action-trail.ts";
import {
	drawLine,
	drawRing,
	fillCircle,
	fillTriangle,
	type RgbaSurface,
} from "./som-draw-primitives.ts";

function mapTrailPoint(
	point: SomActionTrailPoint,
	surface: RgbaSurface,
	roi: NormalizedBounds,
): { readonly x: number; readonly y: number } | undefined {
	const px = ((point.x - roi.x) / roi.width) * (surface.width - 1);
	const py = ((point.y - roi.y) / roi.height) * (surface.height - 1);
	if (px < -0.5 || py < -0.5 || px > surface.width - 0.5 || py > surface.height - 0.5) {
		return undefined;
	}
	return {
		x: Math.max(0, Math.min(surface.width - 1, Math.round(px))),
		y: Math.max(0, Math.min(surface.height - 1, Math.round(py))),
	};
}

function drawClickMarker(
	surface: RgbaSurface,
	point: { readonly x: number; readonly y: number },
	scale: number,
): void {
	const arm = 10 * scale + 2;
	const thickness = 2 * scale + 1;
	drawLine(surface, point.x - arm, point.y, point.x + arm, point.y, 12, 16, 28, 220, thickness + 2);
	drawLine(surface, point.x, point.y - arm, point.x, point.y + arm, 12, 16, 28, 220, thickness + 2);
	drawLine(surface, point.x - arm, point.y, point.x + arm, point.y, 255, 145, 0, 250, thickness);
	drawLine(surface, point.x, point.y - arm, point.x, point.y + arm, 255, 145, 0, 250, thickness);
	const ringRadius = 9 * scale;
	drawRing(surface, point.x, point.y, ringRadius, 12, 16, 28, 215, 2 * scale + 3);
	drawRing(surface, point.x, point.y, ringRadius, 255, 0, 220, 250, 2 * scale);
	fillCircle(surface, point.x, point.y, 2 * scale + 1, 12, 16, 28, 220);
	fillCircle(surface, point.x, point.y, Math.max(1, scale), 255, 145, 0, 250);
}

function drawTrailPath(
	surface: RgbaSurface,
	points: readonly { readonly x: number; readonly y: number }[],
	scale: number,
): void {
	const lineThickness = 2 * scale + 1;
	for (let i = 1; i < points.length; i += 1) {
		const prev = points[i - 1]!;
		const cur = points[i]!;
		drawLine(surface, prev.x, prev.y, cur.x, cur.y, 12, 16, 28, 210, lineThickness + 3);
	}
	for (let i = 1; i < points.length; i += 1) {
		const prev = points[i - 1]!;
		const cur = points[i]!;
		drawLine(surface, prev.x, prev.y, cur.x, cur.y, 255, 145, 0, 245, lineThickness);
	}

	for (let i = 1; i < points.length - 1; i += 1) {
		const p = points[i]!;
		fillCircle(surface, p.x, p.y, 2 * scale + 2, 12, 16, 28, 220);
		fillCircle(surface, p.x, p.y, 2 * scale, 255, 145, 0, 245);
	}

	const start = points[0]!;
	fillCircle(surface, start.x, start.y, 4 * scale + 2, 12, 16, 28, 220);
	fillCircle(surface, start.x, start.y, 2 * scale + 1, 0, 230, 180, 250);

	const end = points[points.length - 1]!;
	let prevDifferent: { readonly x: number; readonly y: number } | undefined;
	for (let i = points.length - 2; i >= 0; i -= 1) {
		const candidate = points[i]!;
		if (candidate.x !== end.x || candidate.y !== end.y) {
			prevDifferent = candidate;
			break;
		}
	}
	let dirX = 0;
	let dirY = -1;
	if (prevDifferent !== undefined) {
		const dx = end.x - prevDifferent.x;
		const dy = end.y - prevDifferent.y;
		const length = Math.hypot(dx, dy);
		if (length > 0) {
			dirX = dx / length;
			dirY = dy / length;
		}
	}
	const perpX = -dirY;
	const perpY = dirX;
	const arrowLen = 11 * scale + 4;
	const arrowHalf = 5 * scale + 2;
	const baseX = end.x - dirX * arrowLen;
	const baseY = end.y - dirY * arrowLen;
	const leftX = baseX + perpX * arrowHalf;
	const leftY = baseY + perpY * arrowHalf;
	const rightX = baseX - perpX * arrowHalf;
	const rightY = baseY - perpY * arrowHalf;
	const haloX = end.x + dirX * 2;
	const haloY = end.y + dirY * 2;
	const haloBaseX = baseX - dirX * 2;
	const haloBaseY = baseY - dirY * 2;
	fillTriangle(
		surface,
		haloX,
		haloY,
		haloBaseX + perpX * (arrowHalf + 2),
		haloBaseY + perpY * (arrowHalf + 2),
		haloBaseX - perpX * (arrowHalf + 2),
		haloBaseY - perpY * (arrowHalf + 2),
		12,
		16,
		28,
		220,
	);
	fillTriangle(surface, end.x, end.y, leftX, leftY, rightX, rightY, 255, 145, 0, 250);

	const ringRadius = 8 * scale + 2;
	drawRing(surface, end.x, end.y, ringRadius, 12, 16, 28, 215, 2 * scale + 3);
	drawRing(surface, end.x, end.y, ringRadius, 255, 0, 220, 250, 2 * scale);
}

export function drawActionTrail(
	surface: RgbaSurface,
	trail: SomActionTrail,
	roi: NormalizedBounds,
): void {
	const mapped = trail.points
		.map((point) => mapTrailPoint(point, surface, roi))
		.filter((point): point is { readonly x: number; readonly y: number } => point !== undefined);
	if (mapped.length === 0) return;
	const scale = surface.width >= 960 ? 2 : 1;
	if (trail.kind === "click" || trail.points.length <= 1 || mapped.length === 1) {
		drawClickMarker(surface, mapped[0]!, scale);
		return;
	}
	drawTrailPath(surface, mapped, scale);
}
