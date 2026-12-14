import { deflateSync, inflateSync } from "node:zlib";
import { normalizedToPixel, type DeviceUiNode } from "@tsukaima/contracts";

export interface RgbaSurface {
	readonly data: Uint8Array;
	readonly height: number;
	readonly width: number;
}

export interface RenderDeviceFrameInput {
	readonly bytes: Uint8Array;
	readonly maxWidth?: number;
	readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
	readonly somGrid: boolean;
	readonly uiNodes?: readonly DeviceUiNode[];
}

export interface RenderedDeviceFrame {
	readonly bytes: Uint8Array;
	readonly height: number;
	readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
	readonly somAnnotated: boolean;
	readonly width: number;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_SOM_DIMENSION_PX = 32;
const SOM_TICKS = [200, 400, 600, 800] as const;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(parts: readonly Uint8Array[]): number {
	let crc = 0xffffffff;
	for (const part of parts) {
		for (let i = 0; i < part.byteLength; i += 1) {
			crc = (CRC_TABLE[(crc ^ (part[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

export function decodePngToRgba(bytes: Uint8Array): RgbaSurface | undefined {
	if (bytes.byteLength < 33) return undefined;
	for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
		if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	let palette: Uint8Array | undefined;
	let trns: Uint8Array | undefined;
	const idatChunks: Uint8Array[] = [];
	let totalIdatBytes = 0;

	while (offset + 8 <= bytes.byteLength) {
		const chunkLen = view.getUint32(offset, false);
		const tag0 = bytes[offset + 4] ?? 0;
		const tag1 = bytes[offset + 5] ?? 0;
		const tag2 = bytes[offset + 6] ?? 0;
		const tag3 = bytes[offset + 7] ?? 0;
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkLen;
		if (dataEnd + 4 > bytes.byteLength) return undefined;
		const tag = String.fromCharCode(tag0, tag1, tag2, tag3);
		const chunkData = bytes.subarray(dataStart, dataEnd);

		if (tag === "IHDR") {
			if (chunkLen < 13) return undefined;
			width = view.getUint32(dataStart, false);
			height = view.getUint32(dataStart + 4, false);
			bitDepth = chunkData[8] ?? 0;
			colorType = chunkData[9] ?? 0;
			const compression = chunkData[10] ?? 0;
			const filter = chunkData[11] ?? 0;
			interlace = chunkData[12] ?? 0;
			if (
				width < 1 ||
				height < 1 ||
				width > 8_192 ||
				height > 8_192 ||
				bitDepth !== 8 ||
				compression !== 0 ||
				filter !== 0 ||
				interlace !== 0
			) {
				return undefined;
			}
		} else if (tag === "PLTE") {
			palette = chunkData;
		} else if (tag === "tRNS") {
			trns = chunkData;
		} else if (tag === "IDAT") {
			idatChunks.push(chunkData);
			totalIdatBytes += chunkData.byteLength;
		} else if (tag === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}

	if (width < 1 || height < 1 || totalIdatBytes === 0) return undefined;
	const bpp =
		colorType === 6
			? 4
			: colorType === 2
				? 3
				: colorType === 4
					? 2
					: colorType === 0 || colorType === 3
						? 1
						: 0;
	if (bpp === 0 || (colorType === 3 && palette === undefined)) return undefined;

	const compressed = idatChunks.length === 1 ? idatChunks[0]! : new Uint8Array(totalIdatBytes);
	if (idatChunks.length > 1) {
		let writeAt = 0;
		for (const part of idatChunks) {
			compressed.set(part, writeAt);
			writeAt += part.byteLength;
		}
	}

	let inflated: Uint8Array;
	try {
		inflated = new Uint8Array(inflateSync(compressed));
	} catch {
		return undefined;
	}

	const stride = width * bpp;
	if (inflated.byteLength < height * (1 + stride)) return undefined;

	const prevRow = new Uint8Array(stride);
	const curRow = new Uint8Array(stride);
	const rgba = new Uint8Array(width * height * 4);

	for (let y = 0; y < height; y += 1) {
		const rowOffset = y * (1 + stride);
		const filterType = inflated[rowOffset] ?? 0;
		const src = inflated.subarray(rowOffset + 1, rowOffset + 1 + stride);

		for (let i = 0; i < stride; i += 1) {
			const raw = src[i] ?? 0;
			const left = i >= bpp ? (curRow[i - bpp] ?? 0) : 0;
			const up = prevRow[i] ?? 0;
			const upLeft = i >= bpp ? (prevRow[i - bpp] ?? 0) : 0;
			if (filterType === 0) curRow[i] = raw;
			else if (filterType === 1) curRow[i] = (raw + left) & 0xff;
			else if (filterType === 2) curRow[i] = (raw + up) & 0xff;
			else if (filterType === 3) curRow[i] = (raw + ((left + up) >> 1)) & 0xff;
			else if (filterType === 4) curRow[i] = (raw + paethPredictor(left, up, upLeft)) & 0xff;
			else return undefined;
		}

		const outBase = y * width * 4;
		if (colorType === 6) {
			rgba.set(curRow, outBase);
		} else if (colorType === 2) {
			for (let x = 0; x < width; x += 1) {
				const s = x * 3;
				const d = outBase + x * 4;
				rgba[d] = curRow[s] ?? 0;
				rgba[d + 1] = curRow[s + 1] ?? 0;
				rgba[d + 2] = curRow[s + 2] ?? 0;
				rgba[d + 3] = 255;
			}
		} else if (colorType === 0) {
			for (let x = 0; x < width; x += 1) {
				const lum = curRow[x] ?? 0;
				const d = outBase + x * 4;
				rgba[d] = lum;
				rgba[d + 1] = lum;
				rgba[d + 2] = lum;
				rgba[d + 3] = 255;
			}
		} else if (colorType === 4) {
			for (let x = 0; x < width; x += 1) {
				const lum = curRow[x * 2] ?? 0;
				const alpha = curRow[x * 2 + 1] ?? 255;
				const d = outBase + x * 4;
				rgba[d] = lum;
				rgba[d + 1] = lum;
				rgba[d + 2] = lum;
				rgba[d + 3] = alpha;
			}
		} else if (colorType === 3 && palette !== undefined) {
			for (let x = 0; x < width; x += 1) {
				const idx = curRow[x] ?? 0;
				const p = idx * 3;
				const d = outBase + x * 4;
				rgba[d] = palette[p] ?? 0;
				rgba[d + 1] = palette[p + 1] ?? 0;
				rgba[d + 2] = palette[p + 2] ?? 0;
				rgba[d + 3] = trns !== undefined && idx < trns.byteLength ? (trns[idx] ?? 255) : 255;
			}
		}
		prevRow.set(curRow);
	}

	return { data: rgba, height, width };
}

function makePngChunk(tag: string, payload: Uint8Array): Uint8Array {
	const tagBytes = new Uint8Array([
		tag.charCodeAt(0),
		tag.charCodeAt(1),
		tag.charCodeAt(2),
		tag.charCodeAt(3),
	]);
	const out = new Uint8Array(12 + payload.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, payload.byteLength, false);
	out.set(tagBytes, 4);
	out.set(payload, 8);
	view.setUint32(8 + payload.byteLength, crc32([tagBytes, payload]), false);
	return out;
}

export function encodeRgbaToPng(surface: RgbaSurface): Uint8Array {
	const { data, height, width } = surface;
	const ihdr = new Uint8Array(13);
	const ihdrView = new DataView(ihdr.buffer);
	ihdrView.setUint32(0, width, false);
	ihdrView.setUint32(4, height, false);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const rowStride = width * 4;
	const rawScanlines = new Uint8Array(height * (1 + rowStride));
	for (let y = 0; y < height; y += 1) {
		const dst = y * (1 + rowStride);
		rawScanlines[dst] = 0; // filter: None
		rawScanlines.set(data.subarray(y * rowStride, (y + 1) * rowStride), dst + 1);
	}
	const compressed = new Uint8Array(deflateSync(rawScanlines, { level: 3 }));
	const ihdrChunk = makePngChunk("IHDR", ihdr);
	const idatChunk = makePngChunk("IDAT", compressed);
	const iendChunk = makePngChunk("IEND", new Uint8Array(0));

	const out = new Uint8Array(
		PNG_SIGNATURE.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength,
	);
	let pos = 0;
	for (const part of [PNG_SIGNATURE, ihdrChunk, idatChunk, iendChunk]) {
		out.set(part, pos);
		pos += part.byteLength;
	}
	return out;
}

export function downscaleRgbaSurface(surface: RgbaSurface, maxWidth: number): RgbaSurface {
	if (surface.width <= maxWidth || maxWidth < 16) return surface;
	const scale = maxWidth / surface.width;
	const dstWidth = Math.max(1, Math.round(surface.width * scale));
	const dstHeight = Math.max(1, Math.round(surface.height * scale));
	const dst = new Uint8Array(dstWidth * dstHeight * 4);
	const src = surface.data;
	const srcW = surface.width;
	const srcH = surface.height;

	for (let dy = 0; dy < dstHeight; dy += 1) {
		const sy0 = Math.min(srcH - 1, Math.floor(dy / scale));
		const sy1 = Math.min(srcH - 1, Math.floor((dy + 0.5) / scale));
		for (let dx = 0; dx < dstWidth; dx += 1) {
			const sx0 = Math.min(srcW - 1, Math.floor(dx / scale));
			const sx1 = Math.min(srcW - 1, Math.floor((dx + 0.5) / scale));
			const o00 = (sy0 * srcW + sx0) * 4;
			const o10 = (sy0 * srcW + sx1) * 4;
			const o01 = (sy1 * srcW + sx0) * 4;
			const o11 = (sy1 * srcW + sx1) * 4;
			const d = (dy * dstWidth + dx) * 4;
			dst[d] = ((src[o00] ?? 0) + (src[o10] ?? 0) + (src[o01] ?? 0) + (src[o11] ?? 0)) >> 2;
			dst[d + 1] =
				((src[o00 + 1] ?? 0) + (src[o10 + 1] ?? 0) + (src[o01 + 1] ?? 0) + (src[o11 + 1] ?? 0)) >>
				2;
			dst[d + 2] =
				((src[o00 + 2] ?? 0) + (src[o10 + 2] ?? 0) + (src[o01 + 2] ?? 0) + (src[o11 + 2] ?? 0)) >>
				2;
			dst[d + 3] =
				((src[o00 + 3] ?? 255) +
					(src[o10 + 3] ?? 255) +
					(src[o01 + 3] ?? 255) +
					(src[o11 + 3] ?? 255)) >>
				2;
		}
	}
	return { data: dst, height: dstHeight, width: dstWidth };
}

// 5x7 bitmap glyphs for '0'-'9' and '#'. Each row is a 5-bit mask (bit 4 = leftmost).
const GLYPHS_5X7: Readonly<Record<string, readonly number[]>> = {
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

function blendPixel(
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

function fillRect(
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

export function drawSomOverlayInPlace(
	surface: RgbaSurface,
	uiNodes?: readonly DeviceUiNode[],
): void {
	const { height, width } = surface;
	const fontScale = width >= 960 ? 2 : 1;

	// 1. Draw [0..1000] Set-of-Mark dashed coordinate grid + axis tick pills.
	for (const tick of SOM_TICKS) {
		const gx = Math.min(width - 1, Math.max(0, Math.round((tick / 1_000) * width)));
		for (let y = 0; y < height; y += 1) {
			if (((y >> 3) & 1) === 0) {
				blendPixel(surface, gx, y, 56, 189, 248, 130);
			}
		}
		drawBadgeLabel(surface, String(tick), gx + 2, 2, fontScale, [15, 23, 42, 205], [125, 211, 252]);

		const gy = Math.min(height - 1, Math.max(0, Math.round((tick / 1_000) * height)));
		for (let x = 0; x < width; x += 1) {
			if (((x >> 3) & 1) === 0) {
				blendPixel(surface, x, gy, 56, 189, 248, 130);
			}
		}
		drawBadgeLabel(surface, String(tick), 2, gy + 2, fontScale, [15, 23, 42, 205], [125, 211, 252]);
	}

	// 2. Draw UI node bounding boxes and #ref badges (capped to 80 for visual clarity).
	if (uiNodes === undefined || uiNodes.length === 0) return;
	const thickness = width >= 960 ? 2 : 1;
	for (const node of uiNodes.slice(0, 80)) {
		const topLeft = normalizedToPixel({ x: node.bounds.x, y: node.bounds.y }, { height, width });
		const bottomRight = normalizedToPixel(
			{
				x: Math.min(1_000, node.bounds.x + node.bounds.width),
				y: Math.min(1_000, node.bounds.y + node.bounds.height),
			},
			{ height, width },
		);
		const boxW = Math.max(4, bottomRight.x - topLeft.x);
		const boxH = Math.max(4, bottomRight.y - topLeft.y);
		const color: readonly [number, number, number] = node.interactive
			? [16, 185, 129]
			: [245, 158, 11];

		fillRect(surface, topLeft.x, topLeft.y, boxW, thickness, color[0], color[1], color[2], 225);
		fillRect(
			surface,
			topLeft.x,
			Math.max(0, topLeft.y + boxH - thickness),
			boxW,
			thickness,
			color[0],
			color[1],
			color[2],
			225,
		);
		fillRect(surface, topLeft.x, topLeft.y, thickness, boxH, color[0], color[1], color[2], 225);
		fillRect(
			surface,
			Math.max(0, topLeft.x + boxW - thickness),
			topLeft.y,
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
			topLeft.x,
			Math.max(0, topLeft.y - (7 * fontScale + fontScale * 2)),
			fontScale,
			[color[0], color[1], color[2], 235],
			[255, 255, 255],
		);
	}
}

function peekPngHeaderSize(
	bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
	if (bytes.byteLength < 24) return undefined;
	for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
		if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
	}
	if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	if (width < 1 || width > 32_768 || height < 1 || height > 32_768) return undefined;
	return { height, width };
}

export function renderSomAndScaleFrame(
	input: RenderDeviceFrameInput,
	fallbackSize?: { readonly height: number; readonly width: number },
): RenderedDeviceFrame {
	if (input.mimeType === "image/png") {
		if (!input.somGrid) {
			const headerSize = peekPngHeaderSize(input.bytes);
			if (
				headerSize !== undefined &&
				(input.maxWidth === undefined || input.maxWidth < 16 || headerSize.width <= input.maxWidth)
			) {
				return {
					bytes: input.bytes,
					height: headerSize.height,
					mimeType: "image/png",
					somAnnotated: false,
					width: headerSize.width,
				};
			}
		}
		const decoded = decodePngToRgba(input.bytes);
		if (decoded !== undefined) {
			const needsScale =
				input.maxWidth !== undefined && input.maxWidth >= 16 && decoded.width > input.maxWidth;
			const canDrawSom =
				input.somGrid &&
				decoded.width >= MIN_SOM_DIMENSION_PX &&
				decoded.height >= MIN_SOM_DIMENSION_PX;
			if (!needsScale && !canDrawSom) {
				return {
					bytes: input.bytes,
					height: decoded.height,
					mimeType: "image/png",
					somAnnotated: false,
					width: decoded.width,
				};
			}
			const working: RgbaSurface = needsScale
				? downscaleRgbaSurface(decoded, input.maxWidth!)
				: {
						data: new Uint8Array(decoded.data),
						height: decoded.height,
						width: decoded.width,
					};
			if (canDrawSom) {
				drawSomOverlayInPlace(working, input.uiNodes);
			}
			return {
				bytes: encodeRgbaToPng(working),
				height: working.height,
				mimeType: "image/png",
				somAnnotated: canDrawSom,
				width: working.width,
			};
		}
	}

	return {
		bytes: input.bytes,
		height: fallbackSize?.height ?? 1,
		mimeType: input.mimeType,
		somAnnotated: false,
		width: fallbackSize?.width ?? 1,
	};
}
