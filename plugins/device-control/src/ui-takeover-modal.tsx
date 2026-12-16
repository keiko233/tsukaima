"use client";

import {
	FastInputAction,
	type DeviceStreamCodec,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import { Button, Switch, usePluginI18n } from "@tsukaima/sdk/ui";
import { Crosshair, Eye, Hand, RefreshCw, Sparkles, Wifi, X } from "lucide-react";
import { useRef, useState } from "react";
import { DeviceSomVectorOverlay } from "./ui-som-overlay.tsx";
import { DeviceTakeoverQuickBar } from "./ui-takeover-quickbar.tsx";
import {
	clampNorm,
	computeNormalizedPoint,
	useTakeoverConsoleSession,
	type ConsoleStreamFps,
	type ConsoleStreamMode,
} from "./ui-takeover-session.tsx";
import { computeFastInputModifiers, forwardViewportKeyEvent } from "./ui-webcodecs-renderer.ts";

interface PointerDownRecord {
	readonly button: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly normX: number;
	readonly normY: number;
}

const DRAG_THRESHOLD_PX = 12;
const FAST_MOVE_INTERVAL_MS = 16;
const POLLING_FPS_OPTIONS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15];
const STREAMING_FPS_OPTIONS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15, 30, 60];

function formatCodecLabel(codec: DeviceStreamCodec | null): string {
	if (codec === "hevc") return "HEVC";
	if (codec === "jpeg") return "JPEG";
	return "H.264";
}

function formatStreamModeBadge(
	mode: ConsoleStreamMode,
	codec: DeviceStreamCodec | null,
	t: (key: string) => string,
): string {
	if (mode === "webcodecs") {
		return `${t("console_mode_webcodecs")} ${formatCodecLabel(codec)}`;
	}
	if (mode === "jpeg-stream") {
		return t("console_mode_jpeg_stream");
	}
	return t("console_mode_polling");
}

export function DeviceTakeoverModal(props: {
	readonly onClose: () => void;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const { target, onClose } = props;

	const [interactive, setInteractive] = useState(true);
	const [somOverlay, setSomOverlay] = useState(false);
	const [fps, setFps] = useState<ConsoleStreamFps>(5);
	const [hoveredNode, setHoveredNode] = useState<DeviceUiNode | null>(null);
	const [hoverCoord, setHoverCoord] = useState<{ readonly x: number; readonly y: number } | null>(
		null,
	);
	const [lastClickCoord, setLastClickCoord] = useState<{
		readonly x: number;
		readonly y: number;
	} | null>(null);
	const pointerDownRef = useRef<PointerDownRecord | null>(null);
	const lastFastMoveMsRef = useRef(0);
	const viewportRef = useRef<HTMLDivElement | null>(null);

	const session = useTakeoverConsoleSession({
		fps,
		interactive,
		somOverlay,
		targetId: target.targetId,
	});
	const {
		acting,
		canvasRef,
		dispatchFastInput,
		dispatchSteps,
		frameSrc,
		meta,
		streamCodec,
		streamMode,
		transportMode,
		triggerManualRefresh,
	} = session;

	const isAndroid = target.platform === "android";
	const isStreaming = streamMode !== "polling";
	const fpsOptions = isStreaming ? STREAMING_FPS_OPTIONS : POLLING_FPS_OPTIONS;

	const handlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
		if (!interactive) return;
		viewportRef.current?.focus();
		const pt = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
		if (isStreaming) {
			dispatchFastInput({
				action: FastInputAction.pointer_down,
				code: event.button,
				modifiers: computeFastInputModifiers(event),
				xNorm: pt.x,
				yNorm: pt.y,
			});
		}
		pointerDownRef.current = {
			button: event.button,
			clientX: event.clientX,
			clientY: event.clientY,
			normX: pt.x,
			normY: pt.y,
		};
	};

	const handlePointerMove = (event: React.PointerEvent<HTMLElement>) => {
		const pt = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
		setHoverCoord(pt);
		if (!interactive || !isStreaming) return;
		const now = Date.now();
		if (now - lastFastMoveMsRef.current < FAST_MOVE_INTERVAL_MS) return;
		lastFastMoveMsRef.current = now;
		dispatchFastInput({
			action: FastInputAction.pointer_move,
			modifiers: computeFastInputModifiers(event),
			xNorm: pt.x,
			yNorm: pt.y,
		});
	};

	const handlePointerUp = (event: React.PointerEvent<HTMLElement>) => {
		const start = pointerDownRef.current;
		pointerDownRef.current = null;
		if (!interactive || start === null) return;
		const end = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
		setLastClickCoord(end);

		if (
			isStreaming &&
			dispatchFastInput({
				action: FastInputAction.pointer_up,
				code: start.button,
				modifiers: computeFastInputModifiers(event),
				xNorm: end.x,
				yNorm: end.y,
			})
		) {
			return;
		}

		const distPx = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY);
		if (start.button === 2) {
			void dispatchSteps([
				isAndroid
					? {
							action: "long_press",
							durationMs: 650,
							kind: "touch",
							x: start.normX,
							y: start.normY,
						}
					: { action: "right_click", kind: "pointer", x: start.normX, y: start.normY },
			]);
			return;
		}

		if (distPx >= DRAG_THRESHOLD_PX) {
			void dispatchSteps([
				isAndroid
					? {
							action: "swipe",
							durationMs: 260,
							kind: "touch",
							toX: end.x,
							toY: end.y,
							x: start.normX,
							y: start.normY,
						}
					: {
							action: "drag",
							durationMs: 260,
							kind: "pointer",
							toX: end.x,
							toY: end.y,
							x: start.normX,
							y: start.normY,
						},
			]);
			return;
		}

		void dispatchSteps([
			isAndroid
				? { action: "tap", kind: "touch", x: end.x, y: end.y }
				: { action: "click", kind: "pointer", x: end.x, y: end.y },
		]);
	};

	const handleWheel = (event: React.WheelEvent<HTMLElement>) => {
		if (!interactive) return;
		const pt = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
		if (
			isStreaming &&
			dispatchFastInput({
				action: FastInputAction.wheel,
				deltaX: Math.round(event.deltaX),
				deltaY: Math.round(event.deltaY),
				modifiers: computeFastInputModifiers(event),
				xNorm: pt.x,
				yNorm: pt.y,
			})
		) {
			return;
		}
		if (isAndroid) {
			const delta = event.deltaY >= 0 ? -240 : 240;
			void dispatchSteps([
				{
					action: "swipe",
					durationMs: 220,
					kind: "touch",
					toX: pt.x,
					toY: clampNorm(pt.y + delta),
					x: pt.x,
					y: pt.y,
				},
			]);
		} else {
			void dispatchSteps([
				{
					action: "scroll",
					deltaY: Math.round(event.deltaY),
					kind: "pointer",
					x: pt.x,
					y: pt.y,
				},
			]);
		}
	};

	const viewportClass = `max-h-[60vh] max-w-full rounded border border-white/15 object-contain ${
		interactive ? "cursor-crosshair" : "cursor-default"
	}`;
	const sharedViewportEvents = {
		onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
			if (interactive) event.preventDefault();
		},
		onDoubleClick: (event: React.MouseEvent<HTMLElement>) => {
			if (!interactive || isAndroid || isStreaming) return;
			const pt = computeNormalizedPoint(
				event.clientX,
				event.clientY,
				event.currentTarget.getBoundingClientRect(),
			);
			void dispatchSteps([{ action: "double_click", kind: "pointer", x: pt.x, y: pt.y }]);
		},
		onPointerDown: handlePointerDown,
		onPointerLeave: () => setHoverCoord(null),
		onPointerMove: handlePointerMove,
		onPointerUp: handlePointerUp,
		onWheel: handleWheel,
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 backdrop-blur-xs">
			<div className="flex max-h-[94vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
					<div>
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-semibold">{target.label}</span>
							<code className="font-mono text-xs text-muted-foreground">{target.targetId}</code>
							<span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px]">
								<Wifi className="size-3 text-primary" />
								{transportMode === "ws" ? t.t("console_stream_ws") : t.t("console_stream_rpc")}
							</span>
							<span className="inline-flex items-center rounded bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
								{formatStreamModeBadge(streamMode, streamCodec, t.t)}
							</span>
							{meta?.captureBackend ? (
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
									{meta.captureBackend}
								</code>
							) : null}
							{interactive ? (
								<span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
									<Hand className="size-3" />
									{t.t("preview_human_takeover_badge")}
								</span>
							) : (
								<span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
									<Eye className="size-3" />
									{t.t("console_view_only_badge")}
								</span>
							)}
						</div>
						<p className="mt-0.5 text-xs text-muted-foreground">{t.t("console_modal_subtitle")}</p>
					</div>

					<Button size="sm" variant="ghost" onClick={onClose}>
						<X className="size-4" />
						{t.t("console_close")}
					</Button>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-muted/30 px-4 py-2 text-xs">
					<div className="flex flex-wrap items-center gap-4">
						<label className="inline-flex items-center gap-2">
							<Switch checked={interactive} onCheckedChange={setInteractive} />
							<span className="font-medium">{t.t("console_takeover_toggle")}</span>
						</label>
						<label className="inline-flex items-center gap-2">
							<Switch
								checked={somOverlay}
								onCheckedChange={(checked) => {
									setSomOverlay(checked);
									if (!checked) setHoveredNode(null);
								}}
							/>
							<span className="inline-flex items-center gap-1">
								<Sparkles className="size-3.5 text-primary" />
								{t.t("console_som_toggle")}
							</span>
						</label>
					</div>

					<div className="flex items-center gap-1">
						{fpsOptions.map((rate) => (
							<Button
								key={rate}
								size="sm"
								variant={fps === rate ? "secondary" : "ghost"}
								onClick={() => setFps(rate)}
							>
								{rate} fps
							</Button>
						))}
						<Button size="sm" variant="ghost" onClick={triggerManualRefresh}>
							<RefreshCw className="size-3.5" />
						</Button>
					</div>
				</div>

				<div className="relative flex min-h-[320px] flex-1 items-center justify-center overflow-auto bg-neutral-950 p-3">
					{isStreaming || frameSrc !== null ? (
						<div
							ref={viewportRef}
							className="relative inline-block select-none outline-none focus-visible:ring-1 focus-visible:ring-primary/60"
							tabIndex={0}
							onKeyDown={(event) => {
								if (interactive && isStreaming) {
									forwardViewportKeyEvent(event, FastInputAction.key_down, dispatchFastInput);
								}
							}}
							onKeyUp={(event) => {
								if (interactive && isStreaming) {
									forwardViewportKeyEvent(event, FastInputAction.key_up, dispatchFastInput);
								}
							}}
						>
							{isStreaming ? (
								<canvas ref={canvasRef} className={viewportClass} {...sharedViewportEvents} />
							) : (
								<img
									alt={target.label}
									className={viewportClass}
									draggable={false}
									src={frameSrc ?? ""}
									{...sharedViewportEvents}
								/>
							)}

							{somOverlay ? (
								<DeviceSomVectorOverlay
									hoveredNode={hoveredNode}
									interactive={interactive}
									nodes={meta?.uiNodes ?? []}
									onHoverNode={setHoveredNode}
									onTriggerA11y={(steps) => void dispatchSteps(steps)}
								/>
							) : null}

							{lastClickCoord !== null ? (
								<span
									className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-400 bg-amber-400/35"
									style={{
										left: `${lastClickCoord.x / 10}%`,
										top: `${lastClickCoord.y / 10}%`,
									}}
								/>
							) : null}
						</div>
					) : (
						<div className="px-4 text-center text-xs text-white/75">
							{meta?.frameUnavailableReason ?? t.t("preview_loading")}
						</div>
					)}
				</div>

				<div className="space-y-2.5 border-t border-border bg-muted/20 px-4 py-3 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
						<span>{t.t("console_pointer_hint")}</span>
						<span className="inline-flex items-center gap-2 font-mono">
							{hoverCoord !== null ? (
								<span className="inline-flex items-center gap-1 text-foreground">
									<Crosshair className="size-3" />({hoverCoord.x}, {hoverCoord.y})
								</span>
							) : null}
							{meta ? (
								<span>
									{meta.nativeResolution.width}x{meta.nativeResolution.height} · #{meta.seq}
									{meta.uiNodeCount > 0 ? ` · ${meta.uiNodeCount} a11y` : ""}
								</span>
							) : null}
						</span>
					</div>

					<DeviceTakeoverQuickBar
						acting={acting}
						interactive={interactive}
						isAndroid={isAndroid}
						onDispatchSteps={(steps) => void dispatchSteps(steps)}
					/>
				</div>
			</div>
		</div>
	);
}
