const ZIGZAG = new Uint8Array([
	0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
	13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52,
	45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

const LUMA_QUANT_BASE: readonly number[] = [
	16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
	14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113,
	92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const CHROMA_QUANT_BASE: readonly number[] = [
	17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
	47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
	99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

const DC_LUMA_BITS: readonly number[] = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_LUMA_VALUES: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const AC_LUMA_BITS: readonly number[] = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const AC_LUMA_VALUES: readonly number[] = [
	0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
	0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
	0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
	0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
	0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
	0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
	0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
	0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
	0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
	0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
	0xf9, 0xfa,
];

const DC_CHROMA_BITS: readonly number[] = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_CHROMA_VALUES: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const AC_CHROMA_BITS: readonly number[] = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
const AC_CHROMA_VALUES: readonly number[] = [
	0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
	0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
	0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
	0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
	0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
	0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
	0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
	0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
	0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
	0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
	0xf9, 0xfa,
];

interface HuffmanTable {
	readonly codes: Uint16Array;
	readonly lengths: Uint8Array;
}

function buildHuffmanTable(bits: readonly number[], values: readonly number[]): HuffmanTable {
	const codes = new Uint16Array(256);
	const lengths = new Uint8Array(256);
	let code = 0;
	let valueIndex = 0;
	for (let bitLength = 1; bitLength <= 16; bitLength += 1) {
		const count = bits[bitLength - 1] ?? 0;
		for (let i = 0; i < count; i += 1) {
			const symbol = values[valueIndex] ?? 0;
			valueIndex += 1;
			codes[symbol] = code;
			lengths[symbol] = bitLength;
			code += 1;
		}
		code <<= 1;
	}
	return { codes, lengths };
}

const DC_LUMA = buildHuffmanTable(DC_LUMA_BITS, DC_LUMA_VALUES);
const AC_LUMA = buildHuffmanTable(AC_LUMA_BITS, AC_LUMA_VALUES);
const DC_CHROMA = buildHuffmanTable(DC_CHROMA_BITS, DC_CHROMA_VALUES);
const AC_CHROMA = buildHuffmanTable(AC_CHROMA_BITS, AC_CHROMA_VALUES);

const DCT_BASIS = (() => {
	const basis = new Float64Array(64);
	for (let u = 0; u < 8; u += 1) {
		const scale = (u === 0 ? Math.SQRT1_2 : 1) / 2;
		for (let x = 0; x < 8; x += 1) {
			basis[u * 8 + x] = scale * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
		}
	}
	return basis;
})();

class JpegWriter {
	private bitBuffer = 0;
	private bitCount = 0;
	private buffer = new Uint8Array(65_536);
	private length = 0;

	private ensure(extra: number): void {
		if (this.length + extra <= this.buffer.length) return;
		let capacity = this.buffer.length * 2;
		while (capacity < this.length + extra) capacity *= 2;
		const next = new Uint8Array(capacity);
		next.set(this.buffer.subarray(0, this.length));
		this.buffer = next;
	}

	public writeByte(byte: number): void {
		this.ensure(1);
		this.buffer[this.length] = byte & 0xff;
		this.length += 1;
	}

	public writeBytes(bytes: ArrayLike<number>): void {
		this.ensure(bytes.length);
		for (let i = 0; i < bytes.length; i += 1) {
			this.buffer[this.length] = (bytes[i] ?? 0) & 0xff;
			this.length += 1;
		}
	}

	public writeU16(value: number): void {
		this.writeByte((value >> 8) & 0xff);
		this.writeByte(value & 0xff);
	}

	public writeAscii(text: string): void {
		for (let i = 0; i < text.length; i += 1) this.writeByte(text.charCodeAt(i));
	}

	public writeBits(value: number, count: number): void {
		if (count <= 0) return;
		this.bitBuffer = (this.bitBuffer << count) | (value & ((1 << count) - 1));
		this.bitCount += count;
		while (this.bitCount >= 8) {
			this.bitCount -= 8;
			const byte = (this.bitBuffer >>> this.bitCount) & 0xff;
			this.ensure(2);
			this.buffer[this.length] = byte;
			this.length += 1;
			if (byte === 0xff) {
				this.buffer[this.length] = 0x00;
				this.length += 1;
			}
		}
		this.bitBuffer &= (1 << this.bitCount) - 1;
	}

	public finishBits(): void {
		if (this.bitCount > 0) {
			const pad = 8 - this.bitCount;
			this.writeBits((1 << pad) - 1, pad);
		}
	}

	public finish(): Uint8Array {
		return this.buffer.slice(0, this.length);
	}
}

function clampByte(value: number): number {
	return Math.min(255, Math.max(0, value));
}

function bitCategory(value: number): number {
	return 32 - Math.clz32(Math.abs(value));
}

function scaledQuantTable(base: readonly number[], quality: number): Uint8Array {
	const clampedQuality = Math.min(100, Math.max(1, Math.round(quality)));
	const scale = clampedQuality < 50 ? Math.floor(5_000 / clampedQuality) : 200 - 2 * clampedQuality;
	const table = new Uint8Array(64);
	for (let i = 0; i < 64; i += 1) {
		const natural = ZIGZAG[i] ?? 0;
		const value = Math.floor(((base[natural] ?? 1) * scale + 50) / 100);
		table[i] = Math.min(255, Math.max(1, value));
	}
	return table;
}

function writeApp0(writer: JpegWriter): void {
	writer.writeByte(0xff);
	writer.writeByte(0xe0);
	writer.writeU16(16);
	writer.writeAscii("JFIF\0");
	writer.writeByte(1);
	writer.writeByte(1);
	writer.writeByte(0);
	writer.writeU16(1);
	writer.writeU16(1);
	writer.writeByte(0);
	writer.writeByte(0);
}

function writeDqt(writer: JpegWriter, luma: Uint8Array, chroma: Uint8Array): void {
	writer.writeByte(0xff);
	writer.writeByte(0xdb);
	writer.writeU16(2 + 65 * 2);
	writer.writeByte(0x00);
	writer.writeBytes(luma);
	writer.writeByte(0x01);
	writer.writeBytes(chroma);
}

function writeSof0(writer: JpegWriter, width: number, height: number): void {
	writer.writeByte(0xff);
	writer.writeByte(0xc0);
	writer.writeU16(8 + 3 * 3);
	writer.writeByte(8);
	writer.writeU16(height);
	writer.writeU16(width);
	writer.writeByte(3);
	writer.writeByte(1);
	writer.writeByte(0x22);
	writer.writeByte(0);
	writer.writeByte(2);
	writer.writeByte(0x11);
	writer.writeByte(1);
	writer.writeByte(3);
	writer.writeByte(0x11);
	writer.writeByte(1);
}

function writeDhtTable(
	writer: JpegWriter,
	tableClass: number,
	tableId: number,
	bits: readonly number[],
	values: readonly number[],
): void {
	writer.writeByte(0xff);
	writer.writeByte(0xc4);
	writer.writeU16(2 + 1 + 16 + values.length);
	writer.writeByte((tableClass << 4) | tableId);
	for (let i = 0; i < 16; i += 1) writer.writeByte(bits[i] ?? 0);
	writer.writeBytes(values);
}

function writeDht(writer: JpegWriter): void {
	writeDhtTable(writer, 0, 0, DC_LUMA_BITS, DC_LUMA_VALUES);
	writeDhtTable(writer, 1, 0, AC_LUMA_BITS, AC_LUMA_VALUES);
	writeDhtTable(writer, 0, 1, DC_CHROMA_BITS, DC_CHROMA_VALUES);
	writeDhtTable(writer, 1, 1, AC_CHROMA_BITS, AC_CHROMA_VALUES);
}

function writeSos(writer: JpegWriter): void {
	writer.writeByte(0xff);
	writer.writeByte(0xda);
	writer.writeU16(6 + 3 * 2);
	writer.writeByte(3);
	writer.writeByte(1);
	writer.writeByte(0x00);
	writer.writeByte(2);
	writer.writeByte(0x11);
	writer.writeByte(3);
	writer.writeByte(0x11);
	writer.writeByte(0);
	writer.writeByte(63);
	writer.writeByte(0);
}

function writeHuffman(writer: JpegWriter, table: HuffmanTable, symbol: number): void {
	const length = table.lengths[symbol] ?? 0;
	if (length === 0) {
		throw new Error(`jpeg: missing Huffman code for symbol 0x${symbol.toString(16)}`);
	}
	writer.writeBits(table.codes[symbol] ?? 0, length);
}

function writeAmplitude(writer: JpegWriter, value: number, category: number): void {
	if (category <= 0) return;
	const bits = value >= 0 ? value : value + (1 << category) - 1;
	writer.writeBits(bits, category);
}

interface BlockScratch {
	readonly input: Float64Array;
	readonly quantized: Int32Array;
	readonly tmp: Float64Array;
	readonly transformed: Float64Array;
}

function loadPlaneBlock(
	scratch: BlockScratch,
	plane: Uint8Array,
	planeWidth: number,
	planeHeight: number,
	blockX: number,
	blockY: number,
): void {
	for (let y = 0; y < 8; y += 1) {
		const sy = Math.min(planeHeight - 1, blockY + y);
		const row = sy * planeWidth;
		for (let x = 0; x < 8; x += 1) {
			const sx = Math.min(planeWidth - 1, blockX + x);
			scratch.input[y * 8 + x] = (plane[row + sx] ?? 0) - 128;
		}
	}
}

function transformAndQuantize(scratch: BlockScratch, quantTable: Uint8Array): void {
	const { input, quantized, tmp, transformed } = scratch;
	const basis = DCT_BASIS;
	for (let y = 0; y < 8; y += 1) {
		const rowOffset = y * 8;
		for (let u = 0; u < 8; u += 1) {
			let sum = 0;
			const basisOffset = u * 8;
			for (let x = 0; x < 8; x += 1) {
				sum += (input[rowOffset + x] ?? 0) * (basis[basisOffset + x] ?? 0);
			}
			tmp[rowOffset + u] = sum;
		}
	}
	for (let u = 0; u < 8; u += 1) {
		for (let v = 0; v < 8; v += 1) {
			let sum = 0;
			const basisOffset = v * 8;
			for (let y = 0; y < 8; y += 1) {
				sum += (tmp[y * 8 + u] ?? 0) * (basis[basisOffset + y] ?? 0);
			}
			transformed[v * 8 + u] = sum;
		}
	}
	for (let k = 0; k < 64; k += 1) {
		const natural = ZIGZAG[k] ?? 0;
		quantized[k] = Math.round((transformed[natural] ?? 0) / (quantTable[k] ?? 1));
	}
}

function encodeBlock(
	writer: JpegWriter,
	scratch: BlockScratch,
	previousDc: Int32Array,
	componentIndex: number,
	dcTable: HuffmanTable,
	acTable: HuffmanTable,
): void {
	const q = scratch.quantized;
	let dc = q[0] ?? 0;
	if (dc > 1_024) dc = 1_024;
	else if (dc < -1_024) dc = -1_024;
	let diff = dc - (previousDc[componentIndex] ?? 0);
	if (diff > 2_047) diff = 2_047;
	else if (diff < -2_047) diff = -2_047;
	previousDc[componentIndex] = dc;

	const dcCategory = bitCategory(diff);
	writeHuffman(writer, dcTable, dcCategory);
	writeAmplitude(writer, diff, dcCategory);

	let zeroRun = 0;
	for (let k = 1; k < 64; k += 1) {
		let coefficient = q[k] ?? 0;
		if (coefficient === 0) {
			zeroRun += 1;
			continue;
		}
		while (zeroRun > 15) {
			writeHuffman(writer, acTable, 0xf0);
			zeroRun -= 16;
		}
		if (coefficient > 1_023) coefficient = 1_023;
		else if (coefficient < -1_023) coefficient = -1_023;
		const category = bitCategory(coefficient);
		writeHuffman(writer, acTable, (zeroRun << 4) | category);
		writeAmplitude(writer, coefficient, category);
		zeroRun = 0;
	}
	if (zeroRun > 0) writeHuffman(writer, acTable, 0x00);
}

export interface RgbaJpegSource {
	readonly data: Uint8Array;
	readonly height: number;
	readonly width: number;
}

export function encodeRgbaToJpeg(surface: RgbaJpegSource, quality = 84): Uint8Array {
	const { data, height, width } = surface;
	if (width < 1 || height < 1) {
		throw new Error("jpeg: surface dimensions must be positive");
	}
	if (width > 65_535 || height > 65_535) {
		throw new Error("jpeg: surface dimensions exceed baseline JPEG limits");
	}
	if (data.byteLength < width * height * 4) {
		throw new Error("jpeg: RGBA buffer is smaller than width * height * 4");
	}

	const lumaQuant = scaledQuantTable(LUMA_QUANT_BASE, quality);
	const chromaQuant = scaledQuantTable(CHROMA_QUANT_BASE, quality);

	const yPlane = new Uint8Array(width * height);
	for (let y = 0; y < height; y += 1) {
		const row = y * width;
		for (let x = 0; x < width; x += 1) {
			const idx = (row + x) * 4;
			const r = data[idx] ?? 0;
			const g = data[idx + 1] ?? 0;
			const b = data[idx + 2] ?? 0;
			yPlane[row + x] = clampByte(Math.round(0.299 * r + 0.587 * g + 0.114 * b));
		}
	}

	const chromaWidth = Math.ceil(width / 2);
	const chromaHeight = Math.ceil(height / 2);
	const cbPlane = new Uint8Array(chromaWidth * chromaHeight);
	const crPlane = new Uint8Array(chromaWidth * chromaHeight);
	for (let cy = 0; cy < chromaHeight; cy += 1) {
		const y0 = cy * 2;
		const y1 = Math.min(y0 + 1, height - 1);
		for (let cx = 0; cx < chromaWidth; cx += 1) {
			const x0 = cx * 2;
			const x1 = Math.min(x0 + 1, width - 1);
			let cbSum = 0;
			let crSum = 0;
			for (let sy = 0; sy < 2; sy += 1) {
				const yy = sy === 0 ? y0 : y1;
				for (let sx = 0; sx < 2; sx += 1) {
					const xx = sx === 0 ? x0 : x1;
					const idx = (yy * width + xx) * 4;
					const r = data[idx] ?? 0;
					const g = data[idx + 1] ?? 0;
					const b = data[idx + 2] ?? 0;
					cbSum += 128 - 0.168_736 * r - 0.331_264 * g + 0.5 * b;
					crSum += 128 + 0.5 * r - 0.418_688 * g - 0.081_312 * b;
				}
			}
			cbPlane[cy * chromaWidth + cx] = clampByte(Math.round(cbSum / 4));
			crPlane[cy * chromaWidth + cx] = clampByte(Math.round(crSum / 4));
		}
	}

	const writer = new JpegWriter();
	writer.writeByte(0xff);
	writer.writeByte(0xd8);
	writeApp0(writer);
	writeDqt(writer, lumaQuant, chromaQuant);
	writeSof0(writer, width, height);
	writeDht(writer);
	writeSos(writer);

	const scratch: BlockScratch = {
		input: new Float64Array(64),
		quantized: new Int32Array(64),
		tmp: new Float64Array(64),
		transformed: new Float64Array(64),
	};
	const previousDc = new Int32Array(3);
	const mcuColumns = Math.ceil(width / 16);
	const mcuRows = Math.ceil(height / 16);

	for (let my = 0; my < mcuRows; my += 1) {
		const pixelY = my * 16;
		const chromaY = my * 8;
		for (let mx = 0; mx < mcuColumns; mx += 1) {
			const pixelX = mx * 16;
			const chromaX = mx * 8;
			for (let blockY = 0; blockY < 2; blockY += 1) {
				for (let blockX = 0; blockX < 2; blockX += 1) {
					loadPlaneBlock(scratch, yPlane, width, height, pixelX + blockX * 8, pixelY + blockY * 8);
					transformAndQuantize(scratch, lumaQuant);
					encodeBlock(writer, scratch, previousDc, 0, DC_LUMA, AC_LUMA);
				}
			}
			loadPlaneBlock(scratch, cbPlane, chromaWidth, chromaHeight, chromaX, chromaY);
			transformAndQuantize(scratch, chromaQuant);
			encodeBlock(writer, scratch, previousDc, 1, DC_CHROMA, AC_CHROMA);

			loadPlaneBlock(scratch, crPlane, chromaWidth, chromaHeight, chromaX, chromaY);
			transformAndQuantize(scratch, chromaQuant);
			encodeBlock(writer, scratch, previousDc, 2, DC_CHROMA, AC_CHROMA);
		}
	}

	writer.finishBits();
	writer.writeByte(0xff);
	writer.writeByte(0xd9);
	return writer.finish();
}
