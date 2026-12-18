import type { NormalizedBounds, RealtimeVideoOverlayMode } from "@tsukaima/contracts";

export const COMPOSITOR_WIDTH = 1280;
export const COMPOSITOR_HEIGHT = 720;
export const HUD_STRIP_HEIGHT = 28;
export const ROI_ZOOM_DURATION_MS = 8_000;
export const SOM_GRID_DIVISIONS = 10;

const NORMALIZED_MAX = 1_000;
const BACKGROUND_COLOR = "#000000";
const SOM_GRID_STROKE = "rgba(74, 222, 128, 0.4)";
const SOM_GRID_LINE_WIDTH = 1;
const HUD_BACKGROUND = "rgba(0, 0, 0, 0.66)";
const HUD_TEXT_COLOR = "#e5e7eb";
const HUD_FONT = "16px system-ui, sans-serif";
const HUD_TEXT_PADDING = 12;

/** A decoded frame surface, satisfied by `ImageBitmap` from `createImageBitmap`. */
export interface CompositorImage {
	readonly width: number;
	readonly height: number;
	close?: () => void;
}

/** The subset of `CanvasRenderingContext2D` the compositor paints with. */
export interface CompositorContext2D {
	fillStyle: string;
	strokeStyle: string;
	lineWidth: number;
	font: string;
	textAlign: string;
	textBaseline: string;
	drawImage(
		image: CompositorImage,
		sx: number,
		sy: number,
		sw: number,
		sh: number,
		dx: number,
		dy: number,
		dw: number,
		dh: number,
	): void;
	fillRect(x: number, y: number, width: number, height: number): void;
	strokeRect(x: number, y: number, width: number, height: number): void;
	fillText(text: string, x: number, y: number): void;
	beginPath(): void;
	moveTo(x: number, y: number): void;
	lineTo(x: number, y: number): void;
	stroke(): void;
}

export interface CompositorCanvasLike {
	readonly width: number;
	readonly height: number;
	getContext(contextId: "2d"): CompositorContext2D | null;
}

export interface CompositorTrackLike {
	stop(): void;
}

export interface CompositorStreamLike {
	getVideoTracks(): readonly CompositorTrackLike[];
}

export type CompositorImageDecoder = (bytes: Uint8Array) => Promise<CompositorImage | null>;

export type CompositorCaptureStream = (
	canvas: CompositorCanvasLike,
	fps: number,
) => CompositorStreamLike | null;

export interface ServerPushedFrame {
	readonly bytes: Uint8Array;
	readonly capturedAtMs?: number;
	readonly privacyBlocked?: boolean;
	readonly privacyBlockedReason?: string;
}

export interface RealtimeVideoCompositorOptions {
	readonly canvas: CompositorCanvasLike;
	readonly decodeImage: CompositorImageDecoder;
	readonly captureStream: CompositorCaptureStream;
	readonly now?: () => number;
	readonly overlayMode?: RealtimeVideoOverlayMode;
	readonly goalStatusText?: string;
}

interface Rect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/** Fits `sourceWidth`x`sourceHeight` inside a target box, preserving aspect ratio (letterbox). */
export function fitLetterbox(
	sourceWidth: number,
	sourceHeight: number,
	targetWidth: number,
	targetHeight: number,
): Rect {
	const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
	const width = sourceWidth * scale;
	const height = sourceHeight * scale;
	return { x: (targetWidth - width) / 2, y: (targetHeight - height) / 2, width, height };
}

/**
 * Composites server-pushed, already edge-redacted JPEG frames onto a fixed 1280x720 surface.
 *
 * All browser primitives (canvas, image decoder, `captureStream`) are injected so the compositor
 * can be unit tested without a DOM. The module never touches globals at import time.
 */
export class RealtimeVideoCompositor {
	readonly #canvas: CompositorCanvasLike;
	readonly #ctx: CompositorContext2D;
	readonly #decodeImage: CompositorImageDecoder;
	readonly #captureStream: CompositorCaptureStream;
	readonly #now: () => number;
	#overlayMode: RealtimeVideoOverlayMode;
	#goalStatusText: string;
	#zoom: { readonly roi: NormalizedBounds; readonly expiresAtMs: number } | null = null;
	#stream: CompositorStreamLike | null = null;
	#disposed = false;

	constructor(options: RealtimeVideoCompositorOptions) {
		const context = options.canvas.getContext("2d");
		if (!context) {
			throw new Error("realtime video compositor requires a 2d canvas context");
		}
		this.#canvas = options.canvas;
		this.#ctx = context;
		this.#decodeImage = options.decodeImage;
		this.#captureStream = options.captureStream;
		this.#now = options.now ?? (() => Date.now());
		this.#overlayMode = options.overlayMode ?? "som_grid_and_hud";
		this.#goalStatusText = options.goalStatusText ?? "";
	}

	get overlayMode(): RealtimeVideoOverlayMode {
		return this.#overlayMode;
	}

	get goalStatusText(): string {
		return this.#goalStatusText;
	}

	setOverlayMode(mode: RealtimeVideoOverlayMode): void {
		this.#overlayMode = mode;
	}

	setGoalStatusText(text: string): void {
		this.#goalStatusText = text;
	}

	/** Zooms onto a normalized `[0, 1000]` region for `ROI_ZOOM_DURATION_MS` (8 s). */
	zoomTo(roi: NormalizedBounds, nowMs: number = this.#now()): void {
		this.#zoom = { roi, expiresAtMs: nowMs + ROI_ZOOM_DURATION_MS };
	}

	resetZoom(): void {
		this.#zoom = null;
	}

	/**
	 * Decodes and paints one server-pushed frame. Returns `true` when the frame was drawn.
	 * Privacy-blocked or undecodable frames blank the surface and are never drawn.
	 */
	async presentFrame(frame: ServerPushedFrame): Promise<boolean> {
		if (this.#disposed) return false;
		if (frame.privacyBlocked) {
			this.blank();
			return false;
		}
		const image = await this.#decodeImage(frame.bytes);
		if (!image || image.width <= 0 || image.height <= 0) {
			this.blank();
			return false;
		}
		try {
			this.#paint(image, this.#activeZoom());
			return true;
		} finally {
			image.close?.();
		}
	}

	/** Paints an opaque `#000000` surface, used for privacy blocks. */
	blank(): void {
		if (this.#disposed) return;
		this.#ctx.fillStyle = BACKGROUND_COLOR;
		this.#ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
	}

	/** Lazily captures a 1 FPS video track from the canvas; `dispose()` stops it. */
	getVideoTrack(): CompositorTrackLike | null {
		if (this.#disposed) return null;
		if (!this.#stream) {
			this.#stream = this.#captureStream(this.#canvas, 1);
		}
		return this.#stream?.getVideoTracks()[0] ?? null;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		const stream = this.#stream;
		this.#stream = null;
		this.#zoom = null;
		if (!stream) return;
		for (const track of stream.getVideoTracks()) {
			track.stop();
		}
	}

	#activeZoom(): NormalizedBounds | null {
		const zoom = this.#zoom;
		if (!zoom) return null;
		if (this.#now() >= zoom.expiresAtMs) {
			this.#zoom = null;
			return null;
		}
		return zoom.roi;
	}

	#paint(image: CompositorImage, zoom: NormalizedBounds | null): void {
		const ctx = this.#ctx;
		ctx.fillStyle = BACKGROUND_COLOR;
		ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);

		const source = zoom
			? this.#cropRect(zoom, image)
			: { x: 0, y: 0, width: image.width, height: image.height };
		if (source.width <= 0 || source.height <= 0) return;

		const dest = fitLetterbox(source.width, source.height, this.#canvas.width, this.#canvas.height);
		ctx.drawImage(
			image,
			source.x,
			source.y,
			source.width,
			source.height,
			dest.x,
			dest.y,
			dest.width,
			dest.height,
		);

		if (this.#overlayMode !== "clean") {
			this.#drawSomGrid(dest);
		}
		if (this.#overlayMode === "som_grid_and_hud") {
			this.#drawGoalHud();
		}
	}

	#cropRect(roi: NormalizedBounds, image: CompositorImage): Rect {
		const scaleX = image.width / NORMALIZED_MAX;
		const scaleY = image.height / NORMALIZED_MAX;
		return {
			x: clamp(roi.x, 0, NORMALIZED_MAX) * scaleX,
			y: clamp(roi.y, 0, NORMALIZED_MAX) * scaleY,
			width: clamp(roi.width, 0, NORMALIZED_MAX) * scaleX,
			height: clamp(roi.height, 0, NORMALIZED_MAX) * scaleY,
		};
	}

	#drawSomGrid(rect: Rect): void {
		const ctx = this.#ctx;
		ctx.strokeStyle = SOM_GRID_STROKE;
		ctx.lineWidth = SOM_GRID_LINE_WIDTH;
		for (let step = 1; step < SOM_GRID_DIVISIONS; step += 1) {
			const x = rect.x + (rect.width * step) / SOM_GRID_DIVISIONS;
			ctx.beginPath();
			ctx.moveTo(x, rect.y);
			ctx.lineTo(x, rect.y + rect.height);
			ctx.stroke();
		}
		for (let step = 1; step < SOM_GRID_DIVISIONS; step += 1) {
			const y = rect.y + (rect.height * step) / SOM_GRID_DIVISIONS;
			ctx.beginPath();
			ctx.moveTo(rect.x, y);
			ctx.lineTo(rect.x + rect.width, y);
			ctx.stroke();
		}
	}

	#drawGoalHud(): void {
		const ctx = this.#ctx;
		const top = this.#canvas.height - HUD_STRIP_HEIGHT;
		ctx.fillStyle = HUD_BACKGROUND;
		ctx.fillRect(0, top, this.#canvas.width, HUD_STRIP_HEIGHT);
		if (this.#goalStatusText.length === 0) return;
		ctx.fillStyle = HUD_TEXT_COLOR;
		ctx.font = HUD_FONT;
		ctx.textAlign = "left";
		ctx.textBaseline = "middle";
		ctx.fillText(this.#goalStatusText, HUD_TEXT_PADDING, top + HUD_STRIP_HEIGHT / 2);
	}
}
