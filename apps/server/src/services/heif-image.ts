import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runManagedProcess, SCRUBBED_COMMAND_ENV } from "@tsukaima/coding";
import { findFfmpeg } from "./animated-frame-sheet.ts";

const DECODE_SCRIPT = fileURLToPath(new URL("./heif-decode-process.ts", import.meta.url));
/** Vision models scale larger images down, so more pixels only cost upload size. */
const MAX_EDGE = 2_048;
const TIMEOUT_MS = 30_000;

async function run(command: string, args: readonly string[], cwd: string): Promise<string> {
	const result = await runManagedProcess({
		args,
		command,
		cwd,
		env: SCRUBBED_COMMAND_ENV,
		maxOutputBytes: 16 * 1024,
		timeoutMs: TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("image conversion timed out");
	if (result.exitCode !== 0) {
		throw new Error(`image conversion failed: ${result.stderr.trim().slice(-300)}`);
	}
	return result.stdout;
}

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
			await run(process.execPath, [DECODE_SCRIPT, input, ...(isAvif ? [] : [pixels])], directory),
		) as { readonly height: number; readonly width: number };
		const base = ["-hide_banner", "-loglevel", "error", "-y"];
		if (isAvif) {
			// The bundled libheif has no AV1 decoder. FFmpeg has one, but versions that do not join
			// tiles return a single tile of a large image, which must not pass for the whole picture.
			await run(
				ffmpeg,
				[...base, "-i", input, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", pixels],
				directory,
			);
			if (Bun.file(pixels).size !== size.width * size.height * 4) {
				throw new Error("this FFmpeg version cannot decode tiled AVIF images");
			}
		}
		await run(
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
