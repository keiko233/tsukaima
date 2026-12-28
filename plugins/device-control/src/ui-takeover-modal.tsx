"use client";

import {
	FastInputAction,
	type DeviceStreamCodec,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import {
	Banner,
	Button,
	Dialog,
	DialogContent,
	IconButton,
	StatusBadge,
	Switch,
	Tag,
	usePluginConnection,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import { Crosshair, Eye, RefreshCw, Sparkles, Wifi } from "lucide-react";
import { useRef, useState } from "react";
import { DeviceEmergencyStopButton } from "./ui-emergency-stop-button.tsx";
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
	if (mode === "webcodecs") return `${t("console_mode_webcodecs")} ${formatCodecLabel(codec)}`;
	if (mode === "jpeg-stream") return t("console_mode_jpeg_stream");
	return t("console_mode_polling");
}

/**
 * Interactive device console rendered inside a real Dialog (P-PL-17):
 * named by `target.label`, focus trapped, Escape always closes the dialog (never forwarded
 * to the remote device so one keypress never both closes the dialog and hits the device),
 * and Emergency stop all stays visible in the dialog header with inline error reporting.
 */
export function DeviceTakeoverModal(props: {
	readonly onClose: () => void;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const connection = usePluginConnection();
	const disconnected = connection?.disconnected === true;
	const { target, onClose } = props;

	const [interactive, setInteractive] = useState(true);
	const [somOverlay, setSomOverlay] = useState(false);
	const [fps, setFps] = useState<ConsoleStreamFps>(5);
	const [hoveredNode, setHoveredNode] = useState<DeviceUiNode | null>(null);
	const [stopError, setStopError] = useState<string | null>(null);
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
		interactive: interactive && !disconnected,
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
	const canInteract = interactive && !disconnected;
	const fpsOptions = isStreaming ? STREAMING_FPS_OPTIONS : POLLING_FPS_OPTIONS;

	const handlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
		if (!canInteract) return;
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
		if (!canInteract || !isStreaming) return;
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
		if (!canInteract || start === null) return;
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
					? { action: "long_press", durationMs: 650, kind: "touch", x: start.normX, y: start.normY }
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
		if (!canInteract) return;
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
				{ action: "scroll", deltaY: Math.round(event.deltaY), kind: "pointer", x: pt.x, y: pt.y },
			]);
		}
	};

	const viewportClass = `max-h-[55vh] max-w-full rounded-sm border border-border object-contain ${
		canInteract ? "cursor-crosshair" : "cursor-default"
	}`;
	const sharedViewportEvents = {
		onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
			if (canInteract) event.preventDefault();
		},
		onDoubleClick: (event: React.MouseEvent<HTMLElement>) => {
			if (!canInteract || isAndroid || isStreaming) return;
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
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				className="max-w-5xl"
				description={t.t("console_modal_subtitle")}
				labels={{ close: t.t("console_close") }}
				size="lg"
				title={
					<span className="flex items-center justify-between gap-2 pe-2">
						<span className="truncate">{target.label}</span>
						<DeviceEmergencyStopButton onError={setStopError} />
					</span>
				}
			>
				<div className="flex flex-wrap items-center gap-2">
					<code className="font-mono text-xs text-muted-foreground">{target.targetId}</code>
					<Tag>
						<span className="inline-flex items-center gap-1">
							<Wifi aria-hidden="true" className="size-3 text-accent-ink" />
							{transportMode === "ws" ? t.t("console_stream_ws") : t.t("console_stream_rpc")}
						</span>
					</Tag>
					<Tag mono>{formatStreamModeBadge(streamMode, streamCodec, t.t)}</Tag>
					{meta?.captureBackend ? <Tag mono>{meta.captureBackend}</Tag> : null}
					{canInteract ? (
						<StatusBadge label={t.t("preview_human_takeover_badge")} state="wait" />
					) : (
						<Tag>
							<span className="inline-flex items-center gap-1">
								<Eye aria-hidden="true" className="size-3" />
								{t.t("console_view_only_badge")}
							</span>
						</Tag>
					)}
				</div>

				{stopError !== null ? (
					<Banner
						title={t.t("emergency_stop_failed", { error: stopError })}
						tone="danger"
						variant="bar"
					/>
				) : null}

				<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-sunk px-3 py-2 text-xs">
					<div className="flex flex-wrap items-center gap-4">
						<div className="inline-flex items-center gap-2">
							<Switch
								aria-label={t.t("console_takeover_toggle")}
								checked={interactive}
								disabled={disconnected}
								onCheckedChange={setInteractive}
							/>
							<span className="font-medium text-ink">{t.t("console_takeover_toggle")}</span>
						</div>
						<div className="inline-flex items-center gap-2">
							<Switch
								aria-label={t.t("console_som_toggle")}
								checked={somOverlay}
								onCheckedChange={(checked) => {
									setSomOverlay(checked);
									if (!checked) setHoveredNode(null);
								}}
							/>
							<span className="inline-flex items-center gap-1 text-ink-soft">
								<Sparkles aria-hidden="true" className="size-3.5 text-accent-ink" />
								{t.t("console_som_toggle")}
							</span>
						</div>
					</div>

					<div className="flex items-center gap-1">
						{fpsOptions.map((rate) => (
							<Button key={rate} size="sm" variant={fps === rate ? "secondary" : "ghost"} onClick={() => setFps(rate)}>
								{rate} fps
							</Button>
						))}
						<IconButton icon={<RefreshCw />} label={t.t("preview_refresh")} size="sm" onClick={triggerManualRefresh} />
					</div>
				</div>

				<div className="relative flex min-h-72 items-center justify-center overflow-auto rounded-xl border border-border bg-sunk p-3">
					{isStreaming || frameSrc !== null ? (
						<div
							ref={viewportRef}
							className="relative inline-block select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
							tabIndex={0}
							onKeyDown={(event) => {
								// Escape always closes the console Dialog (KB-03 / P-PL-17) and never reaches the device.
								if (event.key === "Escape") return;
								if (canInteract && isStreaming) {
									forwardViewportKeyEvent(event, FastInputAction.key_down, dispatchFastInput);
								}
							}}
							onKeyUp={(event) => {
								if (event.key === "Escape") return;
								if (canInteract && isStreaming) {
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
									interactive={canInteract}
									nodes={meta?.uiNodes ?? []}
									onHoverNode={setHoveredNode}
									onTriggerA11y={(steps) => void dispatchSteps(steps)}
								/>
							) : null}
							{lastClickCoord !== null ? (
								<span
									aria-hidden="true"
									className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-warning bg-warning-soft"
									style={{ left: `${lastClickCoord.x / 10}%`, top: `${lastClickCoord.y / 10}%` }}
								/>
							) : null}
						</div>
					) : (
						<div className="px-4 text-center text-xs text-muted-foreground">
							{meta?.frameUnavailableReason ?? t.t("preview_loading")}
						</div>
					)}
				</div>

				<div className="flex flex-col gap-2 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
						<span>{t.t("console_pointer_hint")}</span>
						<span className="inline-flex items-center gap-2 font-mono">
							{hoverCoord !== null ? (
								<span className="inline-flex items-center gap-1 text-ink">
									<Crosshair aria-hidden="true" className="size-3" />({hoverCoord.x}, {hoverCoord.y})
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
						interactive={canInteract}
						isAndroid={isAndroid}
						onDispatchSteps={(steps) => void dispatchSteps(steps)}
					/>
				</div>
			</DialogContent>
		</Dialog>
	);
}
