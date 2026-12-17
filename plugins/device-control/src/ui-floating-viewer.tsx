"use client";

import {
	DndContext,
	PointerSensor,
	useDraggable,
	useSensor,
	useSensors,
	type DragEndEvent,
	type Modifier,
} from "@dnd-kit/core";
import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { usePluginI18n } from "@tsukaima/sdk/ui";
import { ExternalLink, GripHorizontal, X } from "lucide-react";
import { useEffect, useState } from "react";
import { DeviceLiveViewer } from "./ui-live-viewer.tsx";
import { getCachedDeviceSnapshot, subscribeDeviceSnapshot } from "./ui-snapshot-store.ts";
import {
	clampNumber,
	closeFloatingViewer,
	FLOATING_HEADER_PX,
	FLOATING_MAX_WIDTH,
	FLOATING_MIN_WIDTH,
	floatingViewerHeight,
	focusFloatingViewer,
	updateFloatingViewer,
	useFloatingViewers,
	type FloatingViewerState,
} from "./ui-viewer-store.ts";
import { openDeviceViewerPopup } from "./ui-viewer-popup.ts";

/** Keeps the dragged window fully inside the viewport (dnd-kit reports the rect at drag start). */
const restrictToViewport: Modifier = ({ draggingNodeRect, transform }) => {
	if (draggingNodeRect === null || typeof window === "undefined") return transform;
	return {
		...transform,
		x: clampNumber(transform.x, -draggingNodeRect.left, window.innerWidth - draggingNodeRect.right),
		y: clampNumber(
			transform.y,
			-draggingNodeRect.top,
			window.innerHeight - draggingNodeRect.bottom,
		),
	};
};

function useLatestTargets(): {
	readonly loaded: boolean;
	readonly targets: ReadonlyMap<string, DeviceTargetDescriptor>;
} {
	const [state, setState] = useState(() => {
		const snapshot = getCachedDeviceSnapshot();
		return { loaded: snapshot !== null, targets: indexTargets(snapshot) };
	});
	useEffect(
		() =>
			subscribeDeviceSnapshot((snapshot) =>
				setState({ loaded: true, targets: indexTargets(snapshot) }),
			),
		[],
	);
	return state;
}

function indexTargets(
	snapshot: ReturnType<typeof getCachedDeviceSnapshot>,
): ReadonlyMap<string, DeviceTargetDescriptor> {
	const index = new Map<string, DeviceTargetDescriptor>();
	for (const node of snapshot?.nodes ?? []) {
		for (const target of node.targets) index.set(target.targetId, target);
	}
	return index;
}

function FloatingViewerWindow(props: {
	readonly state: FloatingViewerState;
	readonly target: DeviceTargetDescriptor;
	readonly online: boolean;
}) {
	const t = usePluginI18n();
	const { state, target } = props;
	const { attributes, listeners, setNodeRef, transform } = useDraggable({ id: target.targetId });
	const height = floatingViewerHeight(target, state.width);

	const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		event.stopPropagation();
		const handle = event.currentTarget;
		handle.setPointerCapture(event.pointerId);
		const startX = event.clientX;
		const startWidth = state.width;
		const maxByViewport = Math.max(FLOATING_MIN_WIDTH, window.innerWidth - state.x);
		const onMove = (move: PointerEvent) => {
			updateFloatingViewer(target.targetId, {
				width: Math.round(
					clampNumber(
						startWidth + (move.clientX - startX),
						FLOATING_MIN_WIDTH,
						Math.min(FLOATING_MAX_WIDTH, maxByViewport),
					),
				),
			});
		};
		const onEnd = () => {
			handle.removeEventListener("pointermove", onMove);
			handle.removeEventListener("pointerup", onEnd);
			handle.removeEventListener("pointercancel", onEnd);
		};
		handle.addEventListener("pointermove", onMove);
		handle.addEventListener("pointerup", onEnd);
		handle.addEventListener("pointercancel", onEnd);
	};

	return (
		<div
			ref={setNodeRef}
			className="pointer-events-auto fixed flex flex-col overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
			role="dialog"
			aria-label={target.label}
			style={{
				height,
				left: state.x,
				top: state.y,
				transform:
					transform === null ? undefined : `translate3d(${transform.x}px, ${transform.y}px, 0)`,
				width: state.width,
				zIndex: state.z,
			}}
			onPointerDownCapture={() => focusFloatingViewer(target.targetId)}
		>
			<div
				{...attributes}
				{...listeners}
				className="flex shrink-0 cursor-grab touch-none select-none items-center justify-between gap-2 border-b border-border bg-muted/60 px-2 active:cursor-grabbing"
				style={{ height: FLOATING_HEADER_PX }}
				title={t.t("viewer_drag")}
			>
				<span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
					<GripHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="truncate">{target.label}</span>
					{props.online ? null : (
						<span className="rounded bg-destructive/15 px-1 text-[10px] text-destructive">
							{t.t("viewer_target_offline_short")}
						</span>
					)}
				</span>
				{/* Stop pointerdown here so header buttons do not start a drag. */}
				<span
					className="flex shrink-0 items-center gap-0.5"
					onPointerDown={(e) => e.stopPropagation()}
				>
					<button
						className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						title={t.t("viewer_popout")}
						type="button"
						onClick={() => {
							openDeviceViewerPopup(target.targetId);
							closeFloatingViewer(target.targetId);
						}}
					>
						<ExternalLink className="size-3.5" />
					</button>
					<button
						className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						title={t.t("viewer_close")}
						type="button"
						onClick={() => closeFloatingViewer(target.targetId)}
					>
						<X className="size-3.5" />
					</button>
				</span>
			</div>

			<DeviceLiveViewer
				className="flex-1"
				maxWidth={state.width > 640 ? 1_920 : 960}
				showControls={false}
				target={target}
			/>

			<div
				aria-label={t.t("viewer_resize")}
				className="absolute bottom-0 right-0 size-4 cursor-nwse-resize touch-none"
				role="separator"
				onPointerDown={startResize}
			>
				<span className="absolute bottom-1 right-1 size-2 border-b-2 border-r-2 border-white/70" />
			</div>
		</div>
	);
}

/** Renders every open floating viewer. Mount once per panel; state lives in the viewer store. */
export function DeviceFloatingViewerHost() {
	const viewers = useFloatingViewers();
	const { loaded, targets: latest } = useLatestTargets();
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

	const handleDragEnd = (event: DragEndEvent) => {
		const targetId = String(event.active.id);
		const rect = event.active.rect.current.translated;
		const state = viewers.get(targetId);
		if (rect === null || state === undefined) return;
		updateFloatingViewer(targetId, {
			x: Math.round(clampNumber(rect.left, 0, window.innerWidth - rect.width)),
			y: Math.round(clampNumber(rect.top, 0, window.innerHeight - rect.height)),
		});
	};

	if (viewers.size === 0) return null;
	return (
		<DndContext modifiers={[restrictToViewport]} sensors={sensors} onDragEnd={handleDragEnd}>
			<div className="pointer-events-none fixed inset-0 z-[70]">
				{Array.from(viewers.entries()).map(([targetId, state]) => {
					const fresh = latest.get(targetId);
					return (
						<FloatingViewerWindow
							key={targetId}
							online={!loaded || fresh !== undefined}
							state={state}
							target={fresh ?? state.target}
						/>
					);
				})}
			</div>
		</DndContext>
	);
}
