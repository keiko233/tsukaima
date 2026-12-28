"use client";

import {
	useRef,
	useState,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
} from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";

const SIDEBAR_WIDTH_KEY = "tsukaima.webui.sidebar-width.v3";
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 380;
const DEFAULT_SIDEBAR_WIDTH = 288;

function clampWidth(value: number): number {
	return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, value));
}

function readStoredWidth(): number {
	if (typeof window === "undefined") return DEFAULT_SIDEBAR_WIDTH;
	try {
		const stored = window.localStorage.getItem(SIDEBAR_WIDTH_KEY);
		if (stored === null) return DEFAULT_SIDEBAR_WIDTH;
		const parsed = Number(stored);
		return Number.isFinite(parsed) ? clampWidth(parsed) : DEFAULT_SIDEBAR_WIDTH;
	} catch {
		return DEFAULT_SIDEBAR_WIDTH;
	}
}

function saveWidth(width: number): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
	} catch {
		// Ignore quota or private-mode errors.
	}
}

export function SidebarFrame({
	label,
	mobile,
	visible,
	children,
}: {
	readonly label: string;
	readonly mobile: boolean;
	readonly visible: boolean;
	readonly children: ReactNode;
}) {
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
		applyWidth(active.startWidth + event.clientX - active.startX);
	};

	const endResize = () => {
		if (resizeRef.current === null) return;
		resizeRef.current = null;
		saveWidth(widthRef.current);
	};

	const resizeByKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const next = applyWidth(widthRef.current + (event.key === "ArrowRight" ? 16 : -16));
		saveWidth(next);
	};

	return (
		<aside
			aria-label={label}
			style={{ width: mobile ? "100%" : width }}
			className={cn(
				"relative min-h-0 shrink-0 flex-col bg-sidebar",
				visible ? "flex" : "hidden",
				!mobile && "border-r border-border",
			)}
		>
			{children}
			{!mobile && visible ? (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label={m.shell_sidebar_resize()}
					aria-valuemax={MAX_SIDEBAR_WIDTH}
					aria-valuemin={MIN_SIDEBAR_WIDTH}
					aria-valuenow={width}
					tabIndex={0}
					onPointerDown={startResize}
					onPointerMove={moveResize}
					onPointerUp={endResize}
					onPointerCancel={endResize}
					onKeyDown={resizeByKeyboard}
					className="absolute inset-y-0 -right-0.5 z-20 w-1.5 cursor-col-resize touch-none outline-none hover:bg-line2 focus-visible:bg-line2"
				/>
			) : null}
		</aside>
	);
}
