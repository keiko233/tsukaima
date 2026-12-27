"use client";

import { PanelRight, PanelRightClose } from "lucide-react";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type KeyboardEvent,
	type PointerEvent,
	type ReactElement,
	type ReactNode,
} from "react";
import { Drawer, IconButton } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../hooks/use-media-query";
import type { DestinationId } from "./destinations";

const INSPECTOR_WIDTH_KEY = "tsukaima.webui.inspector-width.v1";
const MIN_INSPECTOR_WIDTH = 304;
const MAX_INSPECTOR_WIDTH = 480;
const DEFAULT_INSPECTOR_WIDTH = 344;

function panelStorageKey(destinationId: DestinationId | string): string {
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

export function useInspectorState(destinationId: DestinationId | string) {
	const wide = useMediaQuery("(min-width: 1200px)");
	const compact = useMediaQuery("(max-width: 767px)");
	const key = panelStorageKey(destinationId);

	const [open, setOpenState] = useState<boolean>(() => {
		if (typeof window === "undefined") return true;
		try {
			const stored = window.localStorage.getItem(key);
			if (stored === "1") return true;
			if (stored === "0") return false;
		} catch {
			// Ignore storage errors.
		}
		return window.innerWidth >= 1200;
	});

	const setOpen = useCallback(
		(next: boolean) => {
			setOpenState(next);
			if (typeof window === "undefined") return;
			try {
				window.localStorage.setItem(key, next ? "1" : "0");
			} catch {
				// Ignore storage errors.
			}
		},
		[key],
	);

	const toggle = useCallback(() => {
		setOpen(!open);
	}, [open, setOpen]);

	useEffect(() => {
		if (!wide) {
			try {
				const stored = window.localStorage.getItem(key);
				if (stored === null) setOpenState(false);
			} catch {
				setOpenState(false);
			}
		}
	}, [key, wide]);

	return { wide, compact, open, setOpen, toggle };
}

export interface PageHeaderAction {
	readonly id: string;
	readonly label: string;
	readonly icon: ReactNode;
	readonly onSelect?: () => void;
	readonly render?: ReactElement;
	readonly primary?: boolean;
	readonly destructive?: boolean;
	readonly disabled?: boolean;
	readonly loading?: boolean;
	readonly pressed?: boolean;
	readonly badge?: number;
	readonly overflow?: boolean;
}

/**
 * Returns the inspector header toggle as a `PageHeaderAction` (P-SH-04).
 */
export function useInspectorToggle(open: boolean, onToggle: () => void): PageHeaderAction {
	return {
		id: "inspector-toggle",
		label: open ? m.shell_inspector_close() : m.shell_inspector_open(),
		icon: open ? <PanelRightClose /> : <PanelRight />,
		pressed: open,
		onSelect: onToggle,
	};
}

/**
 * TODO(restack): remove this adapter once `PageHeader` accepts `PageHeaderAction[]` directly.
 */
export function renderInspectorToggleAction(action: PageHeaderAction): ReactNode {
	return (
		<IconButton
			label={action.label}
			{...(action.pressed === undefined ? {} : { pressed: action.pressed })}
			{...(action.disabled === undefined ? {} : { disabled: action.disabled })}
			{...(action.loading === undefined ? {} : { loading: action.loading })}
			{...(action.onSelect === undefined ? {} : { onClick: action.onSelect })}
			icon={action.icon}
		/>
	);
}

export function InspectorToggle({
	open,
	onToggle,
}: {
	readonly open: boolean;
	readonly onToggle: () => void;
}) {
	const action = useInspectorToggle(open, onToggle);
	return renderInspectorToggleAction(action);
}

/**
 * Shared right-hand inspector frame (P-SH-04):
 * - wide (>=1200): docked resizable aside (344px default, 304..480)
 * - medium (768..1199): right Drawer
 * - compact (<768): bottom Drawer sheet
 */
export function Inspector({
	destinationId,
	title,
	actions,
	open: controlledOpen,
	onOpenChange,
	children,
}: {
	readonly destinationId: DestinationId | string;
	readonly title: ReactNode;
	readonly actions?: ReactNode;
	readonly open?: boolean;
	readonly onOpenChange?: (open: boolean) => void;
	readonly children: ReactNode;
}) {
	const state = useInspectorState(destinationId);
	const isOpen = controlledOpen ?? state.open;
	const setIsOpen = onOpenChange ?? state.setOpen;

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
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const next = applyWidth(widthRef.current + (event.key === "ArrowLeft" ? 16 : -16));
		saveWidth(next);
	};

	if (state.wide) {
		if (!isOpen) return null;
		return (
			<aside
				aria-label={typeof title === "string" ? title : m.inspector_title()}
				style={{ width }}
				className="relative flex h-full min-h-0 shrink-0 flex-col border-l border-border bg-sidebar"
			>
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label={m.shell_inspector_resize()}
					aria-valuemax={MAX_INSPECTOR_WIDTH}
					aria-valuemin={MIN_INSPECTOR_WIDTH}
					aria-valuenow={width}
					tabIndex={0}
					onPointerDown={startResize}
					onPointerMove={moveResize}
					onPointerUp={endResize}
					onPointerCancel={endResize}
					onKeyDown={resizeByKeyboard}
					className="absolute inset-y-0 -left-0.5 z-20 w-1.5 cursor-col-resize touch-none outline-none hover:bg-line2 focus-visible:bg-line2"
				/>
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{title}</h2>
					<div className="flex shrink-0 items-center gap-1">
						{actions}
						<IconButton
							label={m.shell_inspector_close()}
							size="sm"
							icon={<PanelRightClose />}
							onClick={() => setIsOpen(false)}
						/>
					</div>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
			</aside>
		);
	}

	return (
		<Drawer
			open={isOpen}
			onOpenChange={setIsOpen}
			side={state.compact ? "bottom" : "right"}
			title={title}
			actions={actions}
		>
			{children}
		</Drawer>
	);
}
