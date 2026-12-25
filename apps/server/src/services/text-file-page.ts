import type { FileHandle } from "node:fs/promises";
import { readFully } from "./local-media-file.ts";

export interface TextFilePage {
	readonly bytes: number;
	readonly content: string;
	/** Offset to continue from, absent at the end of the file. */
	readonly nextOffset?: number;
	/** Byte offset `content` starts at. */
	readonly offset: number;
	readonly totalBytes: number;
	readonly truncated: boolean;
}

const isContinuation = (byte: number | undefined): boolean =>
	byte !== undefined && (byte & 0xc0) === 0x80;

/** Length of the buffer without a UTF-8 character that is cut off at its end. */
function completeLength(buffer: Uint8Array): number {
	let lead = buffer.length - 1;
	while (lead > 0 && buffer.length - lead < 4 && isContinuation(buffer[lead])) lead -= 1;
	const byte = buffer[lead] ?? 0;
	const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
	return lead > 0 && buffer.length - lead < expected ? lead : buffer.length;
}

/**
 * Reads one page of a text file. Pages follow each other without gaps when each read starts at the
 * previous `nextOffset`, and they end at a line break where one is close, otherwise between
 * characters. A negative offset counts from the end of the file.
 */
export async function readTextFilePage(
	handle: FileHandle,
	options: { readonly maxBytes: number; readonly offset: number; readonly sizeBytes: number },
): Promise<TextFilePage> {
	const { sizeBytes } = options;
	const start = options.offset < 0 ? Math.max(0, sizeBytes + options.offset) : options.offset;
	if (start > sizeBytes) {
		throw new Error(`offset ${start} is past the end of the file (${sizeBytes} bytes)`);
	}
	// A page must hold at least one whole character, or reading on would never advance.
	const length = Math.min(Math.max(4, options.maxBytes), sizeBytes - start);
	let page = await readFully(handle, length, start);
	let offset = start;
	if (start > 0) {
		// An offset chosen by the caller can point into the middle of a character.
		let skipped = 0;
		while (skipped < 3 && isContinuation(page[skipped])) skipped += 1;
		page = page.subarray(skipped);
		offset += skipped;
	}
	if (offset + page.length < sizeBytes) {
		const lineEnd = page.lastIndexOf(0x0a) + 1;
		page = page.subarray(0, lineEnd > page.length / 2 ? lineEnd : completeLength(page));
	}
	const end = offset + page.length;
	const truncated = page.length > 0 && end < sizeBytes;
	return {
		bytes: page.length,
		content: page.toString("utf8"),
		...(truncated ? { nextOffset: end } : {}),
		offset,
		totalBytes: sizeBytes,
		truncated,
	};
}
