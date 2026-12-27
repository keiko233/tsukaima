"use client";

import {
	Drawer as UiDrawer,
	DrawerBackdrop as UiDrawerBackdrop,
	DrawerClose as UiDrawerClose,
	DrawerContent as UiDrawerContent,
	DrawerHandle as UiDrawerHandle,
	DrawerTitle as UiDrawerTitle,
} from "@ui-sdk/react/drawer";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";

export const drawerMessages = {
	close: "Close",
	dragHandle: "Resize drawer",
};

export type DrawerMessages = typeof drawerMessages;

export interface DrawerProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	side: "right" | "left" | "bottom";
	title: ReactNode;
	actions?: ReactNode;
	footer?: ReactNode;
	modal?: boolean;
	dismissible?: boolean;
	labels?: Partial<DrawerMessages>;
	className?: string;
	children: ReactNode;
}

const SIDE_PANEL_CLASS: Record<DrawerProps["side"], string> = {
	right:
		"inset-y-0 right-0 flex h-dvh w-inspector max-w-[calc(100vw-2rem)] flex-col border-l border-border bg-sidebar data-starting-style:translate-x-full data-ending-style:translate-x-full",
	left:
		"inset-y-0 left-0 flex h-dvh w-inspector max-w-[calc(100vw-2rem)] flex-col border-r border-border bg-sidebar data-starting-style:-translate-x-full data-ending-style:-translate-x-full",
	bottom:
		"inset-x-0 bottom-0 flex max-h-[90dvh] w-full flex-col rounded-t-2xl border-t border-border bg-card pb-[max(20px,env(safe-area-inset-bottom))] data-starting-style:translate-y-full data-ending-style:translate-y-full",
};

export function Drawer({
	open,
	onOpenChange,
	side,
	title,
	actions,
	footer,
	modal = true,
	dismissible = true,
	labels,
	className,
	children,
}: DrawerProps) {
	const t = useMessages("drawer", drawerMessages, labels);

	return (
		<UiDrawer
			open={open}
			onOpenChange={(next) => onOpenChange(next)}
			side={side}
			modal={modal}
			dismissible={dismissible}
		>
			{modal ? (
				<UiDrawerBackdrop className="fixed inset-0 z-40 bg-scrim transition-opacity duration-220 ease-drawer data-starting-style:opacity-0 data-ending-style:opacity-0" />
			) : null}
			<UiDrawerContent
				className={cn(
					"fixed z-40 text-ink shadow-overlay outline-none transition-transform duration-220 ease-drawer",
					SIDE_PANEL_CLASS[side],
					className,
				)}
			>
				{side === "bottom" ? (
					<div className="flex shrink-0 justify-center pt-2 pb-1">
						<UiDrawerHandle
							aria-label={t("dragHandle")}
							className="h-1 w-9 rounded-full bg-line2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</div>
				) : null}
				<header className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<UiDrawerTitle className="min-w-0 flex-1 truncate text-base font-semibold text-ink">
						{title}
					</UiDrawerTitle>
					<div className="flex shrink-0 items-center gap-1">
						{actions}
						<UiDrawerClose
							render={
								<IconButton
									label={t("close")}
									disabled={!dismissible}
									size="sm"
									icon={<X />}
								/>
							}
						/>
					</div>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
				{footer ? (
					<footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
						{footer}
					</footer>
				) : null}
			</UiDrawerContent>
		</UiDrawer>
	);
}
