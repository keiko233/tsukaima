import { deflateSync, inflateSync } from "node:zlib";
import type { DeviceUiNode, NormalizedBounds } from "@tsukaima/contracts";
import { encodeRgbaToJpeg } from "./jpeg-encoder.ts";
import { drawSomOverlay, type RgbaSurface, type SomOverlayOptions } from "./som-overlay-draw.ts";
import type { SomActionTrail } from "./action-trail.ts";

export type { RgbaSurface, SomOverlayOptions } from "./som-overlay-draw.ts";
export type { SomActionTrail, SomActionTrailKind, SomActionTrailPoint } from "./action-trail.ts";

export interface RenderDeviceFrameInput {
	readonly bytes: Uint8Array;
	readonly cropToRoi?: boolean;
	readonly jpegQuality?: number;
	readonly lastActionTrail?: SomActionTrail;
	readonly maxWidth?: number;
	readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
	readonly outputMimeType?: "image/png" | "image/jpeg";
	readonly roi?: NormalizedBounds;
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

export function cropRgbaToNormalizedBounds(
	surface: RgbaSurface,
	roi: NormalizedBounds,
): RgbaSurface {
	const xStart = Math.min(1_000, Math.max(0, roi.x));
	const yStart = Math.min(1_000, Math.max(0, roi.y));
	const xEnd = Math.min(1_000, Math.max(xStart, roi.x + roi.width));
	const yEnd = Math.min(1_000, Math.max(yStart, roi.y + roi.height));
	const left = Math.max(
		0,
		Math.min(surface.width - 1, Math.floor((xStart / 1_000) * surface.width)),
	);
	const top = Math.max(
		0,
		Math.min(surface.height - 1, Math.floor((yStart / 1_000) * surface.height)),
	);
	const right = Math.max(
		left + 1,
		Math.min(surface.width, Math.ceil((xEnd / 1_000) * surface.width)),
	);
	const bottom = Math.max(
		top + 1,
		Math.min(surface.height, Math.ceil((yEnd / 1_000) * surface.height)),
	);
	const width = right - left;
	const height = bottom - top;
	if (width === surface.width && height === surface.height) return surface;
	const out = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y += 1) {
		const srcStart = ((top + y) * surface.width + left) * 4;
		out.set(surface.data.subarray(srcStart, srcStart + width * 4), y * width * 4);
	}
	return { data: out, height, width };
}

export function drawSomOverlayInPlace(
	surface: RgbaSurface,
	uiNodes?: readonly DeviceUiNode[],
	optionsOrRoi?: SomOverlayOptions | NormalizedBounds,
	lastActionTrail?: SomActionTrail,
): void {
	const options: SomOverlayOptions =
		optionsOrRoi !== undefined && "width" in optionsOrRoi
			? {
					...(lastActionTrail === undefined ? {} : { lastActionTrail }),
					roi: optionsOrRoi,
				}
			: {
					...optionsOrRoi,
					...(lastActionTrail === undefined ? {} : { lastActionTrail }),
				};
	drawSomOverlay(surface, uiNodes, options);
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
		const outputMimeType = input.outputMimeType ?? "image/png";
		const shouldCrop =
			input.cropToRoi === true &&
			input.roi !== undefined &&
			input.roi.width > 0 &&
			input.roi.height > 0;
		if (
			!input.somGrid &&
			!shouldCrop &&
			input.lastActionTrail === undefined &&
			outputMimeType === "image/png"
		) {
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
			const cropped = shouldCrop ? cropRgbaToNormalizedBounds(decoded, input.roi!) : decoded;
			const needsScale =
				input.maxWidth !== undefined && input.maxWidth >= 16 && cropped.width > input.maxWidth;
			const canDrawSom =
				input.somGrid &&
				cropped.width >= MIN_SOM_DIMENSION_PX &&
				cropped.height >= MIN_SOM_DIMENSION_PX;
			const canDrawTrail = input.lastActionTrail !== undefined;
			const cropChanged = cropped.width !== decoded.width || cropped.height !== decoded.height;
			if (
				!needsScale &&
				!canDrawSom &&
				!canDrawTrail &&
				!cropChanged &&
				outputMimeType === "image/png"
			) {
				return {
					bytes: input.bytes,
					height: cropped.height,
					mimeType: "image/png",
					somAnnotated: false,
					width: cropped.width,
				};
			}
			const working: RgbaSurface = needsScale
				? downscaleRgbaSurface(cropped, input.maxWidth!)
				: {
						data: new Uint8Array(cropped.data),
						height: cropped.height,
						width: cropped.width,
					};
			if (canDrawSom || canDrawTrail) {
				drawSomOverlayInPlace(working, input.uiNodes, {
					drawGrid: canDrawSom,
					...(input.lastActionTrail === undefined
						? {}
						: { lastActionTrail: input.lastActionTrail }),
					...(input.roi === undefined ? {} : { roi: input.roi }),
				});
			}
			const bytes =
				outputMimeType === "image/jpeg"
					? encodeRgbaToJpeg(working, input.jpegQuality ?? 84)
					: encodeRgbaToPng(working);
			return {
				bytes,
				height: working.height,
				mimeType: outputMimeType,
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
