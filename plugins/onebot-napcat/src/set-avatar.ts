import type { PluginMediaApi, PluginMediaRecord } from "@tsukaima/sdk";

const MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256_PATTERN = /^[0-9a-f]{64}$/iu;

/**
 * NapCat runs in its own container and cannot read media ids or paths owned by this process, so
 * those become inline bytes. Other references are passed through for NapCat to read.
 */
export async function resolveAvatarUploadFile(
	input: Record<string, unknown>,
	media: PluginMediaApi | undefined,
): Promise<string> {
	const raw = [input.file, input.mediaId, input.sha256].find(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);
	if (raw === undefined) throw new Error("file is required");
	const reference = raw.trim();
	const mediaUri = /^tsukaima:\/\/media\/([^/?#]+)$/iu.exec(reference)?.[1];
	const isPath = reference.startsWith("/") || reference.startsWith("file://");
	const isSha = SHA256_PATTERN.test(reference);
	if (mediaUri === undefined && !isPath && !isSha && !UUID_PATTERN.test(reference)) {
		return reference;
	}
	if (media === undefined || (isPath && media.storeFromLocalFile === undefined)) {
		return reference;
	}

	let record: PluginMediaRecord | undefined;
	if (isPath) {
		record = await media.storeFromLocalFile?.(reference.replace(/^file:\/\//iu, ""), {
			kind: "image",
			origin: { origin: "avatar" },
			source: "generated",
		});
	} else {
		record = isSha
			? await media.findBySha(reference.toLowerCase())
			: await media.findById(mediaUri ?? reference);
	}
	if (record === undefined) throw new Error("avatar media not found");
	if (!record.mimeType.startsWith("image/")) throw new Error("avatar media must be an image");
	const bytes = await media.readBytes(record.id);
	if (bytes.byteLength > MAX_AVATAR_UPLOAD_BYTES) throw new Error("avatar image is too large");
	return `base64://${Buffer.from(bytes).toString("base64")}`;
}
