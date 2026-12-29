"use client";

import { useRouterState } from "@tanstack/react-router";
import { PanelRight, PanelRightClose } from "lucide-react";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
} from "react";
import { Drawer, IconButton, type PageHeaderAction } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../hooks/use-media-query";
import { resolveDestination, type DestinationId } from "./destinations";

const INSPECTOR_WIDTH_KEY = "tsukaima.webui.inspector-width.v1";
const MIN_INSPECTOR_WIDTH = 304;
const MAX_INSPECTOR_WIDTH = 480;
const DEFAULT_INSPECTOR_WIDTH = 344;

function panelStorageKey(destinationId: string): string {
	return `tsukaima.webui.panel.${destinationId}.v1`;
}

function clampWidth(value: number): number {
	return Math.min(MAX_INSPECTOR_WIDTH, Math.max(MIN_INSPECTOR_WIDTH, value));
}

function readStoredWidth(): number {
	if (typeof window === "undefined") return DEFAULT_INSPECTOR_WIDTH;
	try {
		const raw = window.localStorage.getItem(INSPECTOR_WIDTH_KEY);
		if (raw === null) return DEFAULT_INSPECTOR_WIDTH;
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? clampWidth(parsed) : DEFAULT_INSPECTOR_WIDTH;
	} catch {
		return DEFAULT_INSPECTOR_WIDTH;
	}
}

function saveWidth(width: number): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
	} catch {
		// Ignore quota or private-mode errors.
	}
}

// Shared per-destination state (P-SH-04):
// - Docked open state (wide >= 1200 px) persists in localStorage and defaults to open.
// - Overlay open state (drawer/sheet < 1200 px) lives in memory only, starts closed on every load,
//   and is never opened by resizing below 1200 px.
const dockedOpenByDestination = new Map<string, boolean>();
const overlayOpenByDestination = new Map<string, boolean>();
const storeListeners = new Set<() => void>();

function notifyStore(): void {
	for (const listener of storeListeners) listener();
}

function subscribeStore(listener: () => void): () => void {
	storeListeners.add(listener);
	return () => {
		storeListeners.delete(listener);
	};
}

export function readDockedInspectorOpen(destinationId: string): boolean {
	const cached = dockedOpenByDestination.get(destinationId);
	if (cached !== undefined) return cached;
	let initial = true;
	if (typeof window !== "undefined") {
		try {
			const stored = window.localStorage.getItem(panelStorageKey(destinationId));
			if (stored === "0") initial = false;
			else if (stored === "1") initial = true;
		} catch {
			// Ignore storage errors.
		}
	}
	dockedOpenByDestination.set(destinationId, initial);
	return initial;
}

export function readOverlayInspectorOpen(destinationId: string): boolean {
	return overlayOpenByDestination.get(destinationId) ?? false;
}

export function getInspectorOpen(destinationId: string, wide: boolean): boolean {
	return wide ? readDockedInspectorOpen(destinationId) : readOverlayInspectorOpen(destinationId);
}

export function setInspectorOpen(destinationId: string, wide: boolean, next: boolean): void {
	if (wide) {
		if (dockedOpenByDestination.get(destinationId) === next) return;
		dockedOpenByDestination.set(destinationId, next);
		if (typeof window !== "undefined") {
			try {
				window.localStorage.setItem(panelStorageKey(destinationId), next ? "1" : "0");
			} catch {
				// Ignore storage errors.
			}
		}
	} else {
		if ((overlayOpenByDestination.get(destinationId) ?? false) === next) return;
		overlayOpenByDestination.set(destinationId, next);
	}
	notifyStore();
}

export function closeOverlayInspector(destinationId: string): void {
	if ((overlayOpenByDestination.get(destinationId) ?? false) === false) return;
	overlayOpenByDestination.set(destinationId, false);
	notifyStore();
}

/**
 * Test helper: clears in-memory inspector maps between unit tests.
 */
export function resetInspectorStoreForTests(): void {
	dockedOpenByDestination.clear();
	overlayOpenByDestination.clear();
	notifyStore();
}

function useCurrentDestinationId(): DestinationId | string {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	return resolveDestination(pathname)?.id ?? "global";
}

export function useInspectorState(destinationId?: DestinationId | string) {
	const routeDestinationId = useCurrentDestinationId();
	const id = destinationId ?? routeDestinationId;
	const wide = useMediaQuery("(min-width: 1200px)");
	const compact = useMediaQuery("(max-width: 767px)");
	const prevWideRef = useRef(wide);

	// Crossing below 1200 px must never pop open a modal drawer or sheet (P-SH-04).
	useEffect(() => {
		if (prevWideRef.current && !wide) {
			closeOverlayInspector(id);
		}
		prevWideRef.current = wide;
	}, [id, wide]);

	const open = useSyncExternalStore(
		subscribeStore,
		() => getInspectorOpen(id, wide),
		() => wide,
	);

	const setOpen = useCallback(
		(next: boolean) => {
			setInspectorOpen(id, wide, next);
		},
		[id, wide],
	);

	const toggle = useCallback(() => {
		setInspectorOpen(id, wide, !getInspectorOpen(id, wide));
	}, [id, wide]);

	return { destinationId: id, wide, compact, open, setOpen, toggle };
}

/**
 * Returns the inspector header toggle as a `PageHeaderAction` (P-SH-04).
 * Takes no arguments: reads and writes the shared state for the current destination.
 */
export function useInspectorToggle(): PageHeaderAction {
	const { open, toggle } = useInspectorState();
	return {
		id: "inspector-toggle",
		label: open ? m.shell_inspector_close() : m.shell_inspector_open(),
		icon: <PanelRight aria-hidden="true" />,
		pressed: open,
		onSelect: toggle,
	};
}

export interface PaneResizeHandleProps {
	readonly side: "left" | "right";
	readonly label: string;
	readonly min: number;
	readonly max: number;
	readonly value: number;
	readonly onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
	readonly onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
	readonly onPointerUp: () => void;
	readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

/**
 * Shared pixel-width vertical resize handle for SidebarFrame and docked Inspector (P-SH-02, C-RSZ-01):
 * 1 px `border` at rest, 5 px hit area, `bg-line2` on hover/focus/drag, `:focus-visible` ring.
 */
export function PaneResizeHandle({
	side,
	label,
	min,
	max,
	value,
	onPointerDown,
	onPointerMove,
	onPointerUp,
	onKeyDown,
}: PaneResizeHandleProps) {
	const [dragging, setDragging] = useState(false);

	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			aria-valuemax={max}
			aria-valuemin={min}
			aria-valuenow={value}
			tabIndex={0}
			onPointerDown={(event) => {
				setDragging(true);
				onPointerDown(event);
			}}
			onPointerMove={onPointerMove}
			onPointerUp={() => {
				setDragging(false);
				onPointerUp();
			}}
			onPointerCancel={() => {
				setDragging(false);
				onPointerUp();
			}}
			onKeyDown={onKeyDown}
			className={cn(
				"group absolute inset-y-0 z-20 flex w-[5px] cursor-col-resize touch-none justify-center",
				"focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
				side === "right" ? "-right-[2px]" : "-left-[2px]",
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"h-full w-px bg-border transition-colors duration-120 group-hover:w-[2px] group-hover:bg-line2 group-focus-visible:w-[2px] group-focus-visible:bg-line2",
					dragging && "w-[2px] bg-line2",
				)}
			/>
		</div>
	);
}

/**
 * Shared right-hand inspector frame (P-SH-04):
 * - wide (>=1200): docked resizable aside (344px default, 304..480)
 * - medium (768..1199): right Drawer (starts closed, not stored)
 * - compact (<768): bottom Drawer sheet (starts closed, not stored)
 */
export function Inspector({
	destinationId,
	title,
	actions,
	children,
}: {
	readonly destinationId?: DestinationId | string;
	readonly title: ReactNode;
	readonly actions?: ReactNode;
	readonly children: ReactNode;
}) {
	const state = useInspectorState(destinationId);
	const [width, setWidth] = useState(readStoredWidth);
	const widthRef = useRef(width);
	const resizeRef = useRef<{ pointerId: number; startWidth: number; startX: number } | null>(null);

	const applyWidth = (next: number) => {
		const clamped = clampWidth(next);
		widthRef.current = clamped;
		setWidth(clamped);
		return clamped;
	};

	const startResize = (event: PointerEvent<HTMLDivElement>) => {
		resizeRef.current = {
			pointerId: event.pointerId,
			startWidth: widthRef.current,
			startX: event.clientX,
		};
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const moveResize = (event: PointerEvent<HTMLDivElement>) => {
		const active = resizeRef.current;
		if (active === null || active.pointerId !== event.pointerId) return;
		applyWidth(active.startWidth - (event.clientX - active.startX));
	};

	const endResize = () => {
		if (resizeRef.current === null) return;
		resizeRef.current = null;
		saveWidth(widthRef.current);
	};

	const resizeByKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
		let next: number | null = null;
		if (event.key === "ArrowLeft") next = widthRef.current + 16;
		else if (event.key === "ArrowRight") next = widthRef.current - 16;
		else if (event.key === "Home") next = MIN_INSPECTOR_WIDTH;
		else if (event.key === "End") next = MAX_INSPECTOR_WIDTH;
		if (next === null) return;
		event.preventDefault();
		saveWidth(applyWidth(next));
	};

	useEffect(() => {
		if (!state.wide || !state.open) return;
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape") {
				state.setOpen(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [state]);

	if (state.wide) {
		if (!state.open) return null;
		return (
			<aside
				aria-label={typeof title === "string" ? title : m.inspector_title()}
				style={{ width }}
				className="relative flex h-full min-h-0 shrink-0 flex-col bg-sidebar"
			>
				<PaneResizeHandle
					side="left"
					label={m.shell_inspector_resize()}
					min={MIN_INSPECTOR_WIDTH}
					max={MAX_INSPECTOR_WIDTH}
					value={width}
					onPointerDown={startResize}
					onPointerMove={moveResize}
					onPointerUp={endResize}
					onKeyDown={resizeByKeyboard}
				/>
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{title}</h2>
					<div className="flex shrink-0 items-center gap-1 touch:gap-2">
						{actions}
						<IconButton
							label={m.shell_inspector_close()}
							size="sm"
							icon={<PanelRightClose aria-hidden="true" />}
							onClick={() => state.setOpen(false)}
						/>
					</div>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
			</aside>
		);
	}

	return (
		<Drawer
			open={state.open}
			onOpenChange={state.setOpen}
			side={state.compact ? "bottom" : "right"}
			padded={false}
			title={title}
			actions={actions}
		>
			{children}
		</Drawer>
	);
}
