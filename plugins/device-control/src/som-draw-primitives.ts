export interface RgbaSurface {
	readonly data: Uint8Array;
	readonly height: number;
	readonly width: number;
}

export function blendPixel(
	surface: RgbaSurface,
	x: number,
	y: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
): void {
	if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) return;
	const idx = (y * surface.width + x) * 4;
	const inv = 255 - alpha;
	surface.data[idx] = ((r * alpha + (surface.data[idx] ?? 0) * inv) / 255) | 0;
	surface.data[idx + 1] = ((g * alpha + (surface.data[idx + 1] ?? 0) * inv) / 255) | 0;
	surface.data[idx + 2] = ((b * alpha + (surface.data[idx + 2] ?? 0) * inv) / 255) | 0;
	surface.data[idx + 3] = 255;
}

export function fillRect(
	surface: RgbaSurface,
	x0: number,
	y0: number,
	w: number,
	h: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
): void {
	const startX = Math.max(0, x0);
	const startY = Math.max(0, y0);
	const endX = Math.min(surface.width, x0 + w);
	const endY = Math.min(surface.height, y0 + h);
	for (let y = startY; y < endY; y += 1) {
		for (let x = startX; x < endX; x += 1) {
			blendPixel(surface, x, y, r, g, b, alpha);
		}
	}
}

export function drawLine(
	surface: RgbaSurface,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
	thickness: number,
): void {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
	const before = Math.max(0, Math.floor((thickness - 1) / 2));
	const after = Math.max(0, Math.floor(thickness / 2));
	for (let i = 0; i <= steps; i += 1) {
		const px = Math.round(x0 + (dx * i) / steps);
		const py = Math.round(y0 + (dy * i) / steps);
		for (let oy = -before; oy <= after; oy += 1) {
			for (let ox = -before; ox <= after; ox += 1) {
				blendPixel(surface, px + ox, py + oy, r, g, b, alpha);
			}
		}
	}
}

export function fillCircle(
	surface: RgbaSurface,
	cx: number,
	cy: number,
	radius: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
): void {
	const rr = radius * radius;
	for (let dy = -radius; dy <= radius; dy += 1) {
		for (let dx = -radius; dx <= radius; dx += 1) {
			if (dx * dx + dy * dy <= rr) blendPixel(surface, cx + dx, cy + dy, r, g, b, alpha);
		}
	}
}

export function drawCircleRadius(
	surface: RgbaSurface,
	cx: number,
	cy: number,
	radius: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
): void {
	let x = radius;
	let y = 0;
	let err = 1 - x;
	const plot = (px: number, py: number) => blendPixel(surface, cx + px, cy + py, r, g, b, alpha);
	while (x >= y) {
		plot(x, y);
		plot(y, x);
		plot(-y, x);
		plot(-x, y);
		plot(-x, -y);
		plot(-y, -x);
		plot(y, -x);
		plot(x, -y);
		y += 1;
		if (err < 0) err += 2 * y + 1;
		else {
			x -= 1;
			err += 2 * (y - x) + 1;
		}
	}
}

export function drawRing(
	surface: RgbaSurface,
	cx: number,
	cy: number,
	radius: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
	thickness: number,
): void {
	const start = Math.max(0, radius - Math.floor((thickness - 1) / 2));
	const end = radius + Math.floor(thickness / 2);
	for (let rr = start; rr <= end; rr += 1) {
		drawCircleRadius(surface, cx, cy, rr, r, g, b, alpha);
	}
}

export function fillTriangle(
	surface: RgbaSurface,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number,
	r: number,
	g: number,
	b: number,
	alpha: number,
): void {
	const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
	const maxX = Math.min(surface.width - 1, Math.ceil(Math.max(ax, bx, cx)));
	const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
	const maxY = Math.min(surface.height - 1, Math.ceil(Math.max(ay, by, cy)));
	const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
	if (area === 0) return;
	for (let y = minY; y <= maxY; y += 1) {
		for (let x = minX; x <= maxX; x += 1) {
			const w0 = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
			const w1 = ((cx - bx) * (y - by) - (cy - by) * (x - bx)) / area;
			const w2 = ((ax - cx) * (y - cy) - (ay - cy) * (x - cx)) / area;
			if (w0 >= 0 && w1 >= 0 && w2 >= 0) blendPixel(surface, x, y, r, g, b, alpha);
		}
	}
}
