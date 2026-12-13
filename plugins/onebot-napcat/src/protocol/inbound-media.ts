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

async function fetchAudioRecordBytes(
	part: Extract<MessagePart, { type: "audio" }>,
	readAction: OneBotReadAction,
	timeoutMs: number,
): Promise<Uint8Array | undefined> {
	const reference = part.channelRef ?? part.sourceUrl;
	if (reference === undefined) return undefined;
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
		} catch {
			// Fall through to alternative out_format / key shape or get_file fallback.
		}
	}
	try {
		const fallback = await readAction(
			"get_file",
			part.channelRef === undefined ? { file: reference } : { file_id: reference },
			timeoutMs,
		);
		return inboundMediaBytes(fallback);
	} catch {
		return undefined;
	}
}

export async function fetchOneBotInboundMedia(input: {
	readonly maxBytes: number;
	readonly part: MessagePart;
	readonly readAction: OneBotReadAction;
	readonly timeoutMs: number;
}): Promise<Uint8Array | undefined> {
	const { part, readAction, timeoutMs, maxBytes } = input;
	let bytes: Uint8Array | undefined;
	if (part.type === "image" || part.type === "sticker") {
		const reference = part.channelRef ?? part.sourceUrl;
		if (reference === undefined) return undefined;
		bytes = inboundMediaBytes(await readAction("get_image", { file: reference }, timeoutMs));
	} else if (part.type === "file" || part.type === "video") {
		const reference = part.channelRef ?? part.sourceUrl;
		if (reference === undefined) return undefined;
		bytes = inboundMediaBytes(
			await readAction(
				"get_file",
				part.channelRef === undefined ? { file: reference } : { file_id: reference },
				timeoutMs,
			),
		);
	} else if (part.type === "audio") {
		bytes = await fetchAudioRecordBytes(part, readAction, timeoutMs);
	} else {
		return undefined;
	}
	if (bytes === undefined) return undefined;
	if (bytes.byteLength > maxBytes) {
		throw new Error("Inbound media exceeds the channel media size cap");
	}
	return bytes;
}
