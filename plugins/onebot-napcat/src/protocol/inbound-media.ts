import type { MessagePart } from "@tsukaima/contracts";

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
	isPlainRecord(value) ? value : undefined;

const stringOf = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

const decodeBase64 = (value: string, bare: boolean): Uint8Array | undefined => {
	let text = value.trim();
	if (text.startsWith("base64://")) text = text.slice("base64://".length);
	else if (text.startsWith("data:")) {
		const separator = text.indexOf(",");
		if (separator < 0 || !text.slice(5, separator).includes(";base64")) return undefined;
		text = text.slice(separator + 1);
	} else if (!bare) {
		return undefined;
	}
	text = text.replace(/\s+/gu, "");
	if (text.length === 0) return undefined;
	const bytes = Buffer.from(text, "base64");
	return bytes.byteLength === 0 ? undefined : new Uint8Array(bytes);
};

/**
 * Decode the bytes NapCat returns for `get_image`, `get_record`, or `get_file`. Actions answer
 * with media metadata; only an inline `base64` (or an inline `base64://`/data URL) is usable here.
 * A plain CDN URL is deliberately ignored so the host's guarded HTTP path handles external URLs.
 */
export function inboundMediaBytes(raw: unknown): Uint8Array | undefined {
	const response = recordOf(raw);
	if (response === undefined) return undefined;
	const data = recordOf(response.data) ?? response;
	const inline = stringOf(data.base64);
	if (inline !== undefined) return decodeBase64(inline, true);
	for (const key of ["data", "file", "path"] as const) {
		const value = stringOf(data[key]);
		if (value === undefined) continue;
		const bytes = decodeBase64(value, false);
		if (bytes !== undefined) return bytes;
	}
	return undefined;
}

export type OneBotReadAction = (
	action: string,
	params: Record<string, unknown>,
	timeoutMs?: number,
) => Promise<unknown>;

export type OneBotStreamAction = (
	action: string,
	params: Record<string, unknown>,
	timeoutMs: number,
	onFrame: (frame: Record<string, unknown>) => void,
) => Promise<unknown>;

/** Intermediate frame of a NapCat stream action; the last frame has `type: "response"`. */
export const streamFrameOf = (data: unknown): Record<string, unknown> | undefined => {
	const frame = recordOf(data);
	return frame?.type === "stream" ? frame : undefined;
};

const assertWithinCap = (size: unknown, maxBytes: number): void => {
	if (Number(size) > maxBytes) {
		throw new Error("Inbound media exceeds the channel media size cap");
	}
};

/**
 * `get_file` only inlines bytes when NapCat's `enableLocalFile2Url` is on; otherwise it answers
 * with a path inside NapCat's container. `download_file_stream` sends the same file over the
 * existing WebSocket, so neither that setting nor a shared volume is needed.
 */
async function streamFileBytes(
	params: Record<string, unknown>,
	streamAction: OneBotStreamAction,
	timeoutMs: number,
	maxBytes: number,
): Promise<Uint8Array | undefined> {
	const chunks: Buffer[] = [];
	let received = 0;
	const summary = recordOf(
		await streamAction("download_file_stream", params, timeoutMs, (frame) => {
			assertWithinCap(frame.file_size, maxBytes);
			if (frame.data_type !== "file_chunk") return;
			if (frame.index !== chunks.length || typeof frame.data !== "string") {
				throw new Error("OneBot file stream is out of order");
			}
			const chunk = Buffer.from(frame.data, "base64");
			received += chunk.byteLength;
			assertWithinCap(received, maxBytes);
			chunks.push(chunk);
		}),
	);
	if (summary?.total_bytes !== received) throw new Error("OneBot file stream is incomplete");
	return received === 0 ? undefined : new Uint8Array(Buffer.concat(chunks));
}

const convertedFileMetaOf = (
	raw: unknown,
): { readonly filePath?: string; readonly fileSize?: unknown } => {
	const response = recordOf(raw);
	if (response === undefined) return {};
	const data = recordOf(response.data) ?? response;
	const filePath = stringOf(data.file) ?? stringOf(data.path);
	return {
		...(filePath === undefined ? {} : { filePath }),
		...(data.file_size === undefined ? {} : { fileSize: data.file_size }),
	};
};

const isSizeCapError = (error: unknown): boolean =>
	error instanceof Error && error.message.includes("media size cap");

async function fetchAudioRecordBytes(
	part: Extract<MessagePart, { type: "audio" }>,
	readAction: OneBotReadAction,
	streamAction: OneBotStreamAction,
	timeoutMs: number,
	maxBytes: number,
): Promise<Uint8Array | undefined> {
	const reference = part.channelRef ?? part.sourceUrl;
	if (reference === undefined) return undefined;
	assertWithinCap(part.sizeBytes, maxBytes);
	const paramShapes: readonly Record<string, unknown>[] =
		part.channelRef !== undefined
			? [
					{ file: reference, out_format: "mp3" },
					{ file_id: reference, out_format: "mp3" },
					{ file: reference, out_format: "wav" },
					{ file_id: reference, out_format: "wav" },
				]
			: [
					{ file: reference, out_format: "mp3" },
					{ file: reference, out_format: "wav" },
				];
	for (const params of paramShapes) {
		try {
			const data = await readAction("get_record", params, timeoutMs);
			const bytes = inboundMediaBytes(data);
			if (bytes !== undefined && bytes.byteLength > 0) return bytes;
			const meta = convertedFileMetaOf(data);
			if (meta.filePath !== undefined && !/^https?:\/\//iu.test(meta.filePath)) {
				assertWithinCap(meta.fileSize, maxBytes);
				const streamed = await streamFileBytes(
					{ file: meta.filePath },
					streamAction,
					timeoutMs,
					maxBytes,
				);
				if (streamed !== undefined && streamed.byteLength > 0) return streamed;
			}
		} catch (error) {
			if (isSizeCapError(error)) throw error;
			// Fall through to alternative out_format / key shape or get_file fallback.
		}
	}
	const fallbackParams =
		part.channelRef === undefined ? { file: reference } : { file_id: reference };
	try {
		const fallback = await readAction("get_file", fallbackParams, timeoutMs);
		const bytes = inboundMediaBytes(fallback);
		if (bytes !== undefined && bytes.byteLength > 0) return bytes;
		const meta = convertedFileMetaOf(fallback);
		assertWithinCap(meta.fileSize, maxBytes);
		return await streamFileBytes(
			meta.filePath !== undefined && !/^https?:\/\//iu.test(meta.filePath)
				? { file: meta.filePath }
				: fallbackParams,
			streamAction,
			timeoutMs,
			maxBytes,
		);
	} catch (error) {
		if (isSizeCapError(error)) throw error;
		return undefined;
	}
}

export async function fetchOneBotInboundMedia(input: {
	readonly maxBytes: number;
	readonly part: MessagePart;
	readonly readAction: OneBotReadAction;
	readonly streamAction: OneBotStreamAction;
	readonly timeoutMs: number;
}): Promise<Uint8Array | undefined> {
	const { part, readAction, streamAction, timeoutMs, maxBytes } = input;
	let bytes: Uint8Array | undefined;
	if (part.type === "image" || part.type === "sticker") {
		const reference = part.channelRef ?? part.sourceUrl;
		if (reference === undefined) return undefined;
		bytes = inboundMediaBytes(await readAction("get_image", { file: reference }, timeoutMs));
	} else if (part.type === "file" || part.type === "video") {
		const reference = part.channelRef ?? part.sourceUrl;
		if (reference === undefined) return undefined;
		// NapCat cannot cancel a stream, so an oversized file is refused before one is requested.
		assertWithinCap(part.sizeBytes, maxBytes);
		const params = part.channelRef === undefined ? { file: reference } : { file_id: reference };
		const file = await readAction("get_file", params, timeoutMs);
		bytes = inboundMediaBytes(file);
		if (bytes === undefined) {
			assertWithinCap(recordOf(file)?.file_size, maxBytes);
			bytes = await streamFileBytes(params, streamAction, timeoutMs, maxBytes);
		}
	} else if (part.type === "audio") {
		bytes = await fetchAudioRecordBytes(part, readAction, streamAction, timeoutMs, maxBytes);
	} else {
		return undefined;
	}
	if (bytes === undefined) return undefined;
	assertWithinCap(bytes.byteLength, maxBytes);
	return bytes;
}
