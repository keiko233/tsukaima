import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findFfmpeg } from "./animated-frame-sheet.ts";
import { runMediaProcess } from "./media-process.ts";

const DECODE_SCRIPT = fileURLToPath(new URL("./heif-decode-process.ts", import.meta.url));
/** Vision models scale larger images down, so more pixels only cost upload size. */
const MAX_EDGE = 2_048;

/**
 * Converts the primary image of a HEIC or AVIF file to a JPEG that vision models accept, with its
 * rotation applied and its longer edge limited to {@link MAX_EDGE}. Throws when it cannot.
 */
export async function convertHeifToJpeg(
	bytes: Uint8Array,
	mimeType: "image/avif" | "image/heic",
): Promise<Uint8Array> {
	const ffmpeg = findFfmpeg();
	if (ffmpeg === undefined) throw new Error("FFmpeg is not available");
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-heif-"));
	try {
		const input = join(directory, "input");
		const pixels = join(directory, "pixels");
		const output = join(directory, "output.jpg");
		await writeFile(input, bytes);
		const isAvif = mimeType === "image/avif";
		const size = JSON.parse(
			await runMediaProcess(
				process.execPath,
				[DECODE_SCRIPT, input, ...(isAvif ? [] : [pixels])],
				directory,
			),
		) as { readonly height: number; readonly width: number };
		const base = ["-hide_banner", "-loglevel", "error", "-y"];
		if (isAvif) {
			// The bundled libheif has no AV1 decoder. FFmpeg has one, but versions that do not join
			// tiles return a single tile of a large image, which must not pass for the whole picture.
			await runMediaProcess(
				ffmpeg,
				[...base, "-i", input, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", pixels],
				directory,
			);
			if (Bun.file(pixels).size !== size.width * size.height * 4) {
				throw new Error("this FFmpeg version cannot decode tiled AVIF images");
			}
		}
		await runMediaProcess(
			ffmpeg,
			[
				...base,
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgba",
				"-s",
				`${size.width}x${size.height}`,
				"-i",
				pixels,
				"-frames:v",
				"1",
				"-vf",
				`scale=w='min(${MAX_EDGE},iw)':h='min(${MAX_EDGE},ih)':force_original_aspect_ratio=decrease`,
				"-q:v",
				"3",
				output,
			],
			directory,
		);
		return await readFile(output);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}
