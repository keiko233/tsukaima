"use client";

import {
	FastInputAction,
	type DeviceActionStep,
	type DevicePreviewFrameMeta,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import { EmptyState, Spinner, StatusBadge, usePluginI18n } from "@tsukaima/sdk/ui";
import { Pause, Radio, Terminal } from "lucide-react";
import { useRef, useState } from "react";
import type { ConsoleStreamMode } from "./ui-console-protocol.ts";
import { DeviceSomVectorOverlay } from "./ui-som-overlay.tsx";
import { clampNorm, computeNormalizedPoint } from "./ui-takeover-session.tsx";
import {
	computeFastInputModifiers,
	forwardViewportKeyEvent,
	type FastInputDispatch,
} from "./ui-webcodecs-renderer.ts";

interface PointerDownRecord {
	readonly button: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly normX: number;
	readonly normY: number;
}

const DRAG_THRESHOLD_PX = 12;
const FAST_MOVE_INTERVAL_MS = 16;

export function DeviceStageViewport(props: {
	readonly canvasElRef: React.RefObject<HTMLCanvasElement | null>;
	readonly canvasRef: (canvas: HTMLCanvasElement | null) => void;
	readonly containerRef: React.RefObject<HTMLDivElement | null>;
	readonly dispatchFastInput: (input: FastInputDispatch) => boolean;
	readonly dispatchSteps: (steps: readonly DeviceActionStep[]) => Promise<void>;
	readonly frameSrc: string | null;
	readonly humanTakeoverActive: boolean;
	readonly meta: DevicePreviewFrameMeta | null;
	readonly onOpenConnections?: () => void;
	readonly somOverlay: boolean;
	readonly streamMode: ConsoleStreamMode;
	readonly takingOver: boolean;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const {
		canvasElRef,
		canvasRef,
		containerRef,
		dispatchFastInput,
		dispatchSteps,
		frameSrc,
		humanTakeoverActive,
		meta,
		somOverlay,
		streamMode,
		takingOver,
		target,
	} = props;
	const [hoveredNode, setHoveredNode] = useState<DeviceUiNode | null>(null);
	const [lastClickCoord, setLastClickCoord] = useState<{
		readonly x: number;
		readonly y: number;
	} | null>(null);
	const pointerDownRef = useRef<PointerDownRecord | null>(null);
	const lastFastMoveMsRef = useRef(0);
	const viewportRef = useRef<HTMLDivElement | null>(null);

	const canCapture = target.capabilities.includes("frame.capture");
	const isAndroid = target.platform === "android";
	const isStreaming = streamMode !== "polling";
	const hasFrame = isStreaming || frameSrc !== null;
	const isPaused = hasFrame && meta?.frameUnavailableReason !== undefined;
	const width = meta?.nativeResolution.width ?? target.resolution.width;
	const height = meta?.nativeResolution.height ?? target.resolution.height;
	const aspectRatio = width > 0 && height > 0 ? `${width} / ${height}` : "16 / 11";

	const handlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
		if (!takingOver) return;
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
		if (!takingOver || !isStreaming) return;
		const now = Date.now();
		if (now - lastFastMoveMsRef.current < FAST_MOVE_INTERVAL_MS) return;
		lastFastMoveMsRef.current = now;
		const pt = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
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
		if (!takingOver || start === null) return;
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
		if (!takingOver) return;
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

	const sharedEvents = {
		onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
			if (takingOver) event.preventDefault();
		},
		onDoubleClick: (event: React.MouseEvent<HTMLElement>) => {
			if (!takingOver || isAndroid || isStreaming) return;
			const pt = computeNormalizedPoint(
				event.clientX,
				event.clientY,
				event.currentTarget.getBoundingClientRect(),
			);
			void dispatchSteps([{ action: "double_click", kind: "pointer", x: pt.x, y: pt.y }]);
		},
		onPointerDown: handlePointerDown,
		onPointerMove: handlePointerMove,
		onPointerUp: handlePointerUp,
		onWheel: handleWheel,
	};

	const attachCanvas = (canvas: HTMLCanvasElement | null) => {
		canvasElRef.current = canvas;
		canvasRef(canvas);
	};

	if (!canCapture) {
		return (
			<div className="flex min-h-0 flex-1 items-center justify-center bg-sunk p-6">
				<EmptyState
					description={t.t("preview_headless_notice")}
					icon={<Terminal aria-hidden="true" className="size-6" />}
					title={t.t("state_headless")}
				/>
			</div>
		);
	}

	return (
		<div
			ref={containerRef}
			className="flex min-h-96 flex-1 items-center justify-center overflow-hidden bg-sunk p-4 max-md:min-h-64 sm:p-6"
		>
			<div
				ref={viewportRef}
				className={`relative max-h-full w-full max-w-3xl overflow-hidden rounded-2xl border border-border bg-card select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
					takingOver ? "cursor-crosshair" : "cursor-default"
				}`}
				style={{ aspectRatio }}
				tabIndex={takingOver ? 0 : -1}
				onKeyDown={(event) => {
					if (takingOver && isStreaming) {
						forwardViewportKeyEvent(event, FastInputAction.key_down, dispatchFastInput);
					}
				}}
				onKeyUp={(event) => {
					if (takingOver && isStreaming) {
						forwardViewportKeyEvent(event, FastInputAction.key_up, dispatchFastInput);
					}
				}}
			>
				{hasFrame ? (
					isStreaming ? (
						<canvas ref={attachCanvas} className="size-full object-contain" {...sharedEvents} />
					) : (
						<img
							alt={target.label || target.targetId}
							className="size-full object-contain"
							draggable={false}
							src={frameSrc ?? ""}
							{...sharedEvents}
						/>
					)
				) : (
					<div className="flex size-full items-center justify-center bg-sunk">
						<EmptyState
							description={meta?.frameUnavailableReason}
							icon={<Spinner label={t.t("preview_loading")} size={16} />}
							title={t.t("preview_loading")}
						/>
					</div>
				)}

				{somOverlay && hasFrame ? (
					<DeviceSomVectorOverlay
						hoveredNode={hoveredNode}
						interactive={takingOver}
						nodes={meta?.uiNodes ?? []}
						onHoverNode={setHoveredNode}
						onTriggerA11y={(steps) => void dispatchSteps(steps)}
					/>
				) : null}

				{lastClickCoord !== null && takingOver ? (
					<span
						aria-hidden="true"
						className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-warning bg-warning-soft"
						style={{
							left: `${lastClickCoord.x / 10}%`,
							top: `${lastClickCoord.y / 10}%`,
						}}
					/>
				) : null}

				<div className="pointer-events-none absolute top-3 left-3 flex flex-wrap items-center gap-2">
					{hasFrame ? (
						<span className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground">
							{isPaused ? (
								<>
									<Pause aria-hidden="true" className="size-3" />
									{t.t("stage_paused")}
								</>
							) : (
								<>
									<Radio aria-hidden="true" className="size-3" />
									{t.t("stage_live")}
								</>
							)}
						</span>
					) : null}
					{humanTakeoverActive ? (
						<StatusBadge label={t.t("preview_human_takeover_badge")} state="wait" />
					) : null}
				</div>
			</div>
		</div>
	);
}
