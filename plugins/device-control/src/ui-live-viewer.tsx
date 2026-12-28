"use client";

import type { DeviceStreamCodec, DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	IconButton,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Tag,
	cn,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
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
			className={cn("relative flex min-h-0 min-w-0 flex-col bg-sunk", props.className)}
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
					<div className="absolute inset-0 flex items-center justify-center px-3 text-center text-xs text-muted-foreground">
						{meta?.frameUnavailableReason ?? t.t("preview_loading")}
					</div>
				)}

				<div className="pointer-events-none absolute top-2 left-2 flex flex-wrap items-center gap-1">
					<span className="inline-flex h-6 items-center gap-1 rounded-sm bg-primary px-2 text-xs font-medium text-primary-foreground">
						<Eye aria-hidden="true" className="size-3" />
						{t.t("console_view_only_badge")}
					</span>
					<Tag mono>{badge}</Tag>
					{insecureFallback ? (
						<span
							className="pointer-events-auto inline-flex h-6 items-center gap-1 rounded-sm bg-warning-soft px-2 text-xs font-medium text-warning"
							title={t.t("viewer_insecure_hint")}
						>
							<TriangleAlert aria-hidden="true" className="size-3" />
							HTTP
						</span>
					) : null}
				</div>
				<span className="pointer-events-none absolute right-2 bottom-2 rounded-sm bg-primary px-1.5 py-0.5 font-mono text-xs text-primary-foreground tabular-nums">
					{meta !== null
						? `${meta.nativeResolution.width}x${meta.nativeResolution.height}`
						: `${target.resolution.width}x${target.resolution.height}`}
					{transportMode === "rpc" ? " · RPC" : ""}
				</span>
			</div>

			{showControls ? (
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-sidebar px-3 py-1.5 text-xs text-muted-foreground">
					<div className="inline-flex items-center gap-2">
						<span>{t.t("viewer_fps")}</span>
						<Select
							value={String(effectiveFps)}
							onValueChange={(next) => setFps(Number(next) as ConsoleStreamFps)}
						>
							<SelectTrigger aria-label={t.t("viewer_fps")} size="sm" variant="chip">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{fpsOptions.map((rate) => (
									<SelectItem key={rate} value={String(rate)}>
										{t.t("inspector_fps_value", { fps: rate })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<div className="flex items-center gap-1">
						<IconButton
							icon={<RefreshCw />}
							label={t.t("preview_refresh")}
							size="sm"
							onClick={session.triggerManualRefresh}
						/>
						<IconButton
							icon={<Maximize2 />}
							label={t.t("viewer_fullscreen")}
							size="sm"
							onClick={toggleFullscreen}
						/>
						{props.renderActions?.()}
					</div>
				</div>
			) : null}
		</div>
	);
}
