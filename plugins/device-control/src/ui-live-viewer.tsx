"use client";

import type { DeviceStreamCodec, DeviceTargetDescriptor } from "@tsukaima/contracts";
import { cn, usePluginI18n } from "@tsukaima/sdk/ui";
import { Eye, Maximize2, RefreshCw, TriangleAlert } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { ConsoleStreamFps, ConsoleStreamMode } from "./ui-console-protocol.ts";
import { useTakeoverConsoleSession } from "./ui-takeover-session.tsx";
import { isWebCodecsStreamAvailable } from "./ui-webcodecs-renderer.ts";

const STREAMING_FPS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15, 30, 60];
const POLLING_FPS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15];

export function defaultViewerFps(): ConsoleStreamFps {
	return isWebCodecsStreamAvailable() ? 15 : 5;
}

function codecLabel(codec: DeviceStreamCodec | null): string {
	if (codec === "hevc") return "HEVC";
	if (codec === "av1") return "AV1";
	if (codec === "jpeg") return "JPEG";
	return "H.264";
}

function useStreamBadge(mode: ConsoleStreamMode, codec: DeviceStreamCodec | null): string {
	const t = usePluginI18n();
	if (mode === "webcodecs") return `${t.t("console_mode_webcodecs")} ${codecLabel(codec)}`;
	if (mode === "jpeg-stream") return t.t("console_mode_jpeg_stream");
	return t.t("console_mode_polling");
}

/**
 * Read-only live view of one device target. It reuses the console WebSocket + stream relay but
 * never touches the takeover lease, so several of these (card, floating window, popup) can run
 * next to an AI session without pausing it. Pointer and keyboard input are never forwarded.
 */
export function DeviceLiveViewer(props: {
	readonly className?: string;
	readonly initialFps?: ConsoleStreamFps;
	readonly maxWidth?: number;
	/** Extra controls rendered at the end of the control bar. */
	readonly renderActions?: () => ReactNode;
	readonly showControls?: boolean;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const { target, showControls = true } = props;
	const [fps, setFps] = useState<ConsoleStreamFps>(props.initialFps ?? defaultViewerFps());
	const containerRef = useRef<HTMLDivElement | null>(null);

	const session = useTakeoverConsoleSession({
		fps,
		interactive: false,
		maxWidth: props.maxWidth ?? 1_280,
		somOverlay: false,
		targetId: target.targetId,
		viewOnly: true,
	});
	const { canvasRef, frameSrc, meta, streamCodec, streamMode, transportMode } = session;
	const isStreaming = streamMode !== "polling";
	const badge = useStreamBadge(streamMode, streamCodec);
	const insecureFallback =
		streamMode === "jpeg-stream" && typeof window !== "undefined" && !window.isSecureContext;
	const fpsOptions = isStreaming ? STREAMING_FPS : POLLING_FPS;
	const effectiveFps = fpsOptions.includes(fps) ? fps : (fpsOptions[fpsOptions.length - 1] ?? fps);

	const toggleFullscreen = () => {
		const el = containerRef.current;
		if (el === null) return;
		if (document.fullscreenElement !== null) void document.exitFullscreen();
		else void el.requestFullscreen?.();
	};

	return (
		<div
			ref={containerRef}
			className={cn("relative flex min-h-0 min-w-0 flex-col bg-black", props.className)}
		>
			<div className="relative min-h-0 flex-1 overflow-hidden">
				{isStreaming ? (
					<canvas ref={canvasRef} className="absolute inset-0 size-full object-contain" />
				) : frameSrc !== null ? (
					<img
						alt={target.label}
						className="absolute inset-0 size-full object-contain"
						draggable={false}
						src={frameSrc}
					/>
				) : (
					<div className="absolute inset-0 flex items-center justify-center px-3 text-center text-[11px] text-white/75">
						{meta?.frameUnavailableReason ?? t.t("preview_loading")}
					</div>
				)}

				<div className="pointer-events-none absolute left-1.5 top-1.5 flex flex-wrap items-center gap-1">
					<span className="inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white/85">
						<Eye className="size-3" />
						{t.t("console_view_only_badge")}
					</span>
					<span className="rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/85">
						{badge}
					</span>
					{insecureFallback ? (
						<span
							className="pointer-events-auto inline-flex items-center gap-1 rounded bg-amber-500/85 px-1.5 py-0.5 text-[10px] font-medium text-black"
							title={t.t("viewer_insecure_hint")}
						>
							<TriangleAlert className="size-3" />
							HTTP
						</span>
					) : null}
				</div>
				<span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white/85">
					{meta !== null
						? `${meta.nativeResolution.width}x${meta.nativeResolution.height}`
						: `${target.resolution.width}x${target.resolution.height}`}
					{transportMode === "rpc" ? " · RPC" : ""}
				</span>
			</div>

			{showControls ? (
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-neutral-900 px-2 py-1 text-[11px] text-white/80">
					<label className="inline-flex items-center gap-1.5">
						<span>{t.t("viewer_fps")}</span>
						<select
							className="rounded border border-white/15 bg-neutral-800 px-1 py-0.5 text-[11px] text-white"
							value={effectiveFps}
							onChange={(event) => setFps(Number(event.target.value) as ConsoleStreamFps)}
						>
							{fpsOptions.map((rate) => (
								<option key={rate} value={rate}>
									{rate} fps
								</option>
							))}
						</select>
					</label>
					<div className="flex items-center gap-1">
						<button
							className="rounded p-1 hover:bg-white/10"
							title={t.t("preview_refresh")}
							type="button"
							onClick={session.triggerManualRefresh}
						>
							<RefreshCw className="size-3.5" />
						</button>
						<button
							className="rounded p-1 hover:bg-white/10"
							title={t.t("viewer_fullscreen")}
							type="button"
							onClick={toggleFullscreen}
						>
							<Maximize2 className="size-3.5" />
						</button>
						{props.renderActions?.()}
					</div>
				</div>
			) : null}
		</div>
	);
}
