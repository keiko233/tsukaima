import { deflateSync, gunzipSync, inflateSync } from "node:zlib";
import { normalizedToPixel, type NormalizedBounds } from "@tsukaima/contracts";

export interface RgbaImageSurface {
	readonly data: Uint8Array;
	readonly height: number;
	readonly width: number;
}

export interface LumaGrid {
	readonly data: Uint8Array;
	readonly height: number;
	readonly width: number;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

/**
 * Decode an 8-bit non-interlaced PNG buffer into a packed RGBA surface.
 */
export function decodePngSurface(bytes: Uint8Array): RgbaImageSurface | undefined {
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
	let palette: Uint8Array | undefined;
	let trns: Uint8Array | undefined;
	const idatChunks: Uint8Array[] = [];
	let totalIdatBytes = 0;

	while (offset + 8 <= bytes.byteLength) {
		const chunkLen = view.getUint32(offset, false);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkLen;
		if (dataEnd + 4 > bytes.byteLength) return undefined;
		const tag = String.fromCharCode(
			bytes[offset + 4] ?? 0,
			bytes[offset + 5] ?? 0,
			bytes[offset + 6] ?? 0,
			bytes[offset + 7] ?? 0,
		);
		const chunkData = bytes.subarray(dataStart, dataEnd);

		if (tag === "IHDR") {
			if (chunkLen < 13) return undefined;
			width = view.getUint32(dataStart, false);
			height = view.getUint32(dataStart + 4, false);
			bitDepth = chunkData[8] ?? 0;
			colorType = chunkData[9] ?? 0;
			const compression = chunkData[10] ?? 0;
			const filter = chunkData[11] ?? 0;
			const interlace = chunkData[12] ?? 0;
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

/**
 * Decode an Android `screencap` raw framebuffer (without `-p`, optionally gzipped via `RawWithGzip`).
 * Header format (little-endian uint32):
 * - Legacy 12-byte header: [width, height, format]
 * - Android 8+ 16-byte header: [width, height, format, colorspace]
 * Formats: 1 = RGBA_8888, 2 = RGBX_8888, 3 = RGB_888, 4 = RGB_565, 5 = BGRA_8888.
 */
export function decodeAndroidRawScreencap(rawOrGz: Uint8Array): RgbaImageSurface | undefined {
	if (rawOrGz.byteLength < 16) return undefined;
	let buf = rawOrGz;
	if (buf[0] === 0x1f && buf[1] === 0x8b) {
		try {
			buf = new Uint8Array(gunzipSync(buf));
		} catch {
			return undefined;
		}
	}
	if (buf.byteLength < 16) return undefined;
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const width = view.getUint32(0, true);
	const height = view.getUint32(4, true);
	const format = view.getUint32(8, true);
	if (width < 1 || height < 1 || width > 8_192 || height > 8_192) return undefined;

	const pixels = width * height;
	const bpp =
		format === 3 ? 3 : format === 4 ? 2 : format === 1 || format === 2 || format === 5 ? 4 : 0;
	if (bpp === 0) return undefined;
	const payloadBytes = pixels * bpp;
	const headerLen =
		buf.byteLength >= 16 + payloadBytes && buf.byteLength - payloadBytes >= 16
			? 16
			: buf.byteLength >= 12 + payloadBytes
				? 12
				: -1;
	if (headerLen === -1) return undefined;

	const src = buf.subarray(headerLen, headerLen + payloadBytes);
	if (format === 1) {
		return { data: new Uint8Array(src), height, width };
	}
	const rgba = new Uint8Array(pixels * 4);
	if (format === 2) {
		rgba.set(src);
		for (let i = 3; i < rgba.byteLength; i += 4) rgba[i] = 255;
	} else if (format === 5) {
		for (let p = 0; p < pixels; p += 1) {
			const o = p * 4;
			rgba[o] = src[o + 2] ?? 0;
			rgba[o + 1] = src[o + 1] ?? 0;
			rgba[o + 2] = src[o] ?? 0;
			rgba[o + 3] = src[o + 3] ?? 255;
		}
	} else if (format === 3) {
		for (let p = 0; p < pixels; p += 1) {
			const s = p * 3;
			const d = p * 4;
			rgba[d] = src[s] ?? 0;
			rgba[d + 1] = src[s + 1] ?? 0;
			rgba[d + 2] = src[s + 2] ?? 0;
			rgba[d + 3] = 255;
		}
	} else if (format === 4) {
		for (let p = 0; p < pixels; p += 1) {
			const lo = src[p * 2] ?? 0;
			const hi = src[p * 2 + 1] ?? 0;
			const v = (hi << 8) | lo;
			const d = p * 4;
			rgba[d] = (((v >> 11) & 0x1f) * 255) / 31;
			rgba[d + 1] = (((v >> 5) & 0x3f) * 255) / 63;
			rgba[d + 2] = ((v & 0x1f) * 255) / 31;
			rgba[d + 3] = 255;
		}
	}
	return { data: rgba, height, width };
}

export function encodePngSurface(surface: RgbaImageSurface, compressionLevel = 2): Uint8Array {
	const { data, height, width } = surface;
	const ihdr = new Uint8Array(13);
	const ihdrView = new DataView(ihdr.buffer);
	ihdrView.setUint32(0, width, false);
	ihdrView.setUint32(4, height, false);
	ihdr[8] = 8;
	ihdr[9] = 6;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const rowStride = width * 4;
	const rawScanlines = new Uint8Array(height * (1 + rowStride));
	for (let y = 0; y < height; y += 1) {
		const dst = y * (1 + rowStride);
		rawScanlines[dst] = 0;
		rawScanlines.set(data.subarray(y * rowStride, (y + 1) * rowStride), dst + 1);
	}
	const compressed = new Uint8Array(deflateSync(rawScanlines, { level: compressionLevel }));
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

export function cropRgbaSurfaceNormalized(
	surface: RgbaImageSurface,
	roi: NormalizedBounds,
): RgbaImageSurface {
	const tl = normalizedToPixel({ x: roi.x, y: roi.y }, surface);
	const br = normalizedToPixel(
		{
			x: Math.min(1_000, roi.x + roi.width),
			y: Math.min(1_000, roi.y + roi.height),
		},
		surface,
	);
	const x0 = Math.max(0, Math.min(surface.width - 1, tl.x));
	const y0 = Math.max(0, Math.min(surface.height - 1, tl.y));
	const w = Math.max(1, Math.min(surface.width - x0, br.x - x0 + 1));
	const h = Math.max(1, Math.min(surface.height - y0, br.y - y0 + 1));
	if (x0 === 0 && y0 === 0 && w === surface.width && h === surface.height) {
		return surface;
	}
	const cropped = new Uint8Array(w * h * 4);
	for (let row = 0; row < h; row += 1) {
		const srcStart = ((y0 + row) * surface.width + x0) * 4;
		cropped.set(surface.data.subarray(srcStart, srcStart + w * 4), row * w * 4);
	}
	return { data: cropped, height: h, width: w };
}

/**
 * Downsample a surface (or its normalized ROI) into a compact ITU-R BT.601 luma grid
 * (`Y = 0.299 R + 0.587 G + 0.114 B`) for deterministic, zero-token `roi_luma` and
 * `frame_delta` evaluations on actual pixels rather than compressed DEFLATE bytes.
 */
export function extractRoiLumaGrid(
	surface: RgbaImageSurface,
	roi?: NormalizedBounds,
	maxGridDim = 128,
): LumaGrid {
	const region = roi === undefined ? surface : cropRgbaSurfaceNormalized(surface, roi);
	const dstW = Math.max(1, Math.min(maxGridDim, region.width));
	const dstH = Math.max(1, Math.min(maxGridDim, region.height));
	const luma = new Uint8Array(dstW * dstH);

	for (let gy = 0; gy < dstH; gy += 1) {
		const sy = Math.min(region.height - 1, Math.floor(((gy + 0.5) / dstH) * region.height));
		for (let gx = 0; gx < dstW; gx += 1) {
			const sx = Math.min(region.width - 1, Math.floor(((gx + 0.5) / dstW) * region.width));
			const idx = (sy * region.width + sx) * 4;
			const r = region.data[idx] ?? 0;
			const g = region.data[idx + 1] ?? 0;
			const b = region.data[idx + 2] ?? 0;
			luma[gy * dstW + gx] = (77 * r + 150 * g + 29 * b) >> 8;
		}
	}
	return { data: luma, height: dstH, width: dstW };
}

export function computeMeanLuma(grid: LumaGrid): number {
	if (grid.data.byteLength === 0) return 0;
	let sum = 0;
	for (let i = 0; i < grid.data.byteLength; i += 1) {
		sum += grid.data[i] ?? 0;
	}
	return sum / grid.data.byteLength;
}

export function computeLumaFrameDelta(prev: LumaGrid, next: LumaGrid): number {
	if (prev.width !== next.width || prev.height !== next.height) {
		return 1;
	}
	const count = prev.data.byteLength;
	if (count === 0) return 0;
	let absDiffSum = 0;
	for (let i = 0; i < count; i += 1) {
		absDiffSum += Math.abs((prev.data[i] ?? 0) - (next.data[i] ?? 0));
	}
	return Math.min(1, absDiffSum / (count * 255));
}
