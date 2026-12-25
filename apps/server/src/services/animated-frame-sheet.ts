import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FrameSheetLogger {
	debug?(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Many vision providers only accept a single still image. Animated GIF/WebP inputs are sampled
 * into one contact sheet via FFmpeg so the model can read the motion as a time sequence.
 */
export interface FrameSheet {
	readonly bytes: Uint8Array;
	readonly frameCount: number;
	readonly mimeType: "image/png";
}

export interface FrameSheetOptions {
	/** Width of one frame cell in the sheet. Defaults to 224px. */
	readonly cellSize?: number;
	readonly ffmpegPath?: string | undefined;
	readonly logger?: FrameSheetLogger | undefined;
	/** Frames sampled across the animation. Defaults to 6 and is capped at 12. */
	readonly maxFrames?: number;
	readonly timeoutMs?: number;
}

const DEFAULT_CELL_SIZE = 224;
const DEFAULT_MAX_FRAMES = 6;
const MAX_MAX_FRAMES = 12;
const DEFAULT_TIMEOUT_MS = 15_000;
/** Bounded decode, so a long GIF cannot fill the temp directory. */
const FRAME_EXTRACT_LIMIT = 120;
const SHEET_GAP = 4;
const FRAME_FILE_PATTERN = /^frame-(\d+)\.png$/u;

const RIFF = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP = [0x57, 0x45, 0x42, 0x50] as const;
const VP8X = [0x56, 0x50, 0x38, 0x58] as const;

function startsWith(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (bytes.byteLength < offset + expected.length) return false;
	return expected.every((value, index) => bytes[offset + index] === value);
}

/** An animated WebP carries the animation flag in its VP8X extended header. */
export function isAnimatedWebp(bytes: Uint8Array): boolean {
	return (
		startsWith(bytes, 0, RIFF) &&
		startsWith(bytes, 8, WEBP) &&
		startsWith(bytes, 12, VP8X) &&
		((bytes[20] ?? 0) & 0x02) !== 0
	);
}

export function isAnimatedImage(mimeType: string, bytes: Uint8Array): boolean {
	const type = mimeType.toLowerCase();
	if (type === "image/gif") return true;
	return type === "image/webp" && isAnimatedWebp(bytes);
}

export function findFfmpeg(configured?: string): string | undefined {
	const candidate = configured?.trim() || process.env.TSUKAIMA_FFMPEG_PATH?.trim();
	if (candidate !== undefined && candidate.length > 0) return candidate;
	return Bun.which("ffmpeg") ?? undefined;
}

function runFfmpeg(ffmpeg: string, args: readonly string[], timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let stderr = "";
		const child = spawn(ffmpeg, [...args], { stdio: ["ignore", "ignore", "pipe"] });
		const finish = (error?: Error): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error === undefined) resolve();
			else reject(error);
		};
		const timer = setTimeout(
			() => {
				try {
					child.kill("SIGKILL");
				} catch {}
				finish(new Error("animated frame sheet ffmpeg timed out"));
			},
			Math.max(250, timeoutMs),
		);
		child.stderr?.on("data", (chunk: unknown) => {
			if (stderr.length >= 2_000) return;
			stderr += String(chunk);
		});
		child.once("error", (error) => finish(error));
		child.once("close", (code) => {
			if (code === 0) {
				finish();
				return;
			}
			const detail = stderr.replace(/\s+/gu, " ").trim().slice(0, 500);
			finish(new Error(detail.length > 0 ? `ffmpeg failed: ${detail}` : `ffmpeg exited ${code}`));
		});
	});
}

function frameFiles(files: readonly string[]): string[] {
	return files
		.filter((file) => FRAME_FILE_PATTERN.test(file))
		.toSorted((left, right) => {
			const leftIndex = Number(FRAME_FILE_PATTERN.exec(left)?.[1] ?? 0);
			const rightIndex = Number(FRAME_FILE_PATTERN.exec(right)?.[1] ?? 0);
			return leftIndex - rightIndex;
		});
}

function sampleIndices(total: number, wanted: number): number[] {
	const count = Math.min(total, Math.max(2, wanted));
	if (count >= total) return Array.from({ length: total }, (_, index) => index);
	if (count === 1) return [0];
	return Array.from({ length: count }, (_, index) =>
		Math.round((index * (total - 1)) / (count - 1)),
	);
}

/**
 * Decode an animated GIF/WebP with FFmpeg, sample frames evenly, and tile them left-to-right,
 * top-to-bottom onto a white PNG contact sheet without native canvas dependencies.
 * Returns undefined for still images or when FFmpeg is unavailable, so callers keep original bytes.
 */
export async function buildAnimatedFrameSheet(
	bytes: Uint8Array,
	mimeType: string,
	options: FrameSheetOptions = {},
): Promise<FrameSheet | undefined> {
	if (!isAnimatedImage(mimeType, bytes)) return undefined;
	const ffmpeg = findFfmpeg(options.ffmpegPath);
	if (ffmpeg === undefined) return undefined;
	const logger = options.logger;
	const maxFrames = Math.max(
		2,
		Math.min(MAX_MAX_FRAMES, Math.floor(options.maxFrames ?? DEFAULT_MAX_FRAMES)),
	);
	const cellSize = Math.max(32, Math.min(512, Math.floor(options.cellSize ?? DEFAULT_CELL_SIZE)));
	const timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-animated-sheet-"));
	try {
		const extension = mimeType.toLowerCase() === "image/webp" ? "webp" : "gif";
		const inputPath = join(directory, `input.${extension}`);
		await writeFile(inputPath, bytes);
		try {
			await runFfmpeg(
				ffmpeg,
				[
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-i",
					inputPath,
					"-vf",
					"format=rgba",
					"-frames:v",
					String(FRAME_EXTRACT_LIMIT),
					"-f",
					"image2",
					"-start_number",
					"0",
					join(directory, "frame-%03d.png"),
				],
				timeoutMs,
			);
		} catch (error) {
			logger?.debug?.("animated frame sheet extraction failed", {
				error: error instanceof Error ? error.message : String(error),
				mimeType,
			});
			return undefined;
		}
		const files = frameFiles(await readdir(directory));
		if (files.length < 2) return undefined;
		const indices = sampleIndices(files.length, maxFrames);
		for (const [sampleIndex, frameIndex] of indices.entries()) {
			const sourceName = files[frameIndex];
			if (sourceName === undefined) continue;
			const targetName = `sample-${String(sampleIndex).padStart(3, "0")}.png`;
			await rename(join(directory, sourceName), join(directory, targetName));
		}
		const columns = Math.ceil(Math.sqrt(indices.length));
		const rows = Math.ceil(indices.length / columns);
		const sheetPath = join(directory, "sheet.png");
		const tileFilter = [
			`scale=${cellSize}:-1:flags=lanczos`,
			"format=rgba",
			`tile=${columns}x${rows}:padding=${SHEET_GAP}:margin=${SHEET_GAP}:color=white`,
		].join(",");
		try {
			await runFfmpeg(
				ffmpeg,
				[
					"-hide_banner",
					"-loglevel",
					"error",
					"-y",
					"-start_number",
					"0",
					"-i",
					join(directory, "sample-%03d.png"),
					"-frames:v",
					"1",
					"-vf",
					tileFilter,
					sheetPath,
				],
				timeoutMs,
			);
		} catch (error) {
			logger?.debug?.("animated frame sheet tiling failed", {
				error: error instanceof Error ? error.message : String(error),
				mimeType,
			});
			return undefined;
		}
		const png = await readFile(sheetPath);
		if (png.byteLength === 0) return undefined;
		logger?.debug?.("animated frame sheet built", {
			bytes: png.byteLength,
			decodedFrames: files.length,
			frameCount: indices.length,
			mimeType,
		});
		return { bytes: new Uint8Array(png), frameCount: indices.length, mimeType: "image/png" };
	} finally {
		await rm(directory, { force: true, recursive: true }).catch(() => undefined);
	}
}
