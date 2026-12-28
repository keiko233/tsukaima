import type { PluginMediaApi, PluginMediaRecord, PluginMediaSource } from "@tsukaima/sdk";

export function stickerOriginForSource(source: PluginMediaSource) {
	return source === "webui" ? "uploaded" : source === "channel" ? "received" : "generated";
}

export function storeStickerMedia(
	media: PluginMediaApi,
	input: {
		readonly bytes: Uint8Array;
		readonly height?: number | undefined;
		readonly mimeType: string;
		readonly source: PluginMediaSource;
		readonly width?: number | undefined;
	},
): Promise<PluginMediaRecord> {
	return media.store({
		bytes: input.bytes,
		...(input.height === undefined ? {} : { height: input.height }),
		kind: "sticker",
		mimeType: input.mimeType,
		origin: { origin: stickerOriginForSource(input.source) },
		source: input.source,
		...(input.width === undefined ? {} : { width: input.width }),
	});
}
