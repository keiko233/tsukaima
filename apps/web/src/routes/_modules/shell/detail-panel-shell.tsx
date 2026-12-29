"use client";

import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Drawer, IconButton } from "@tsukaima/ui";
import { useMediaQuery } from "../hooks/use-media-query";

/**
 * Shared responsive detail panel shell:
 * - wide (>= 1200px): docked right aside when `open` (or `dockedOpen`) is true
 * - medium (768..1199px): right Drawer when `open`
 * - compact (< 768px): bottom sheet Drawer when `open`
 */
export function DetailPanelShell({
	open,
	dockedOpen,
	title,
	closeLabel,
	actions,
	onClose,
	children,
}: {
	readonly open: boolean;
	readonly dockedOpen?: boolean | undefined;
	readonly title: string;
	readonly closeLabel: string;
	readonly actions?: ReactNode;
	readonly onClose: () => void;
	readonly children: ReactNode;
}) {
	const wide = useMediaQuery("(min-width: 1200px)");
	const compact = useMediaQuery("(max-width: 767px)");
	const showDocked = dockedOpen ?? open;

	useEffect(() => {
		if (!wide || !showDocked) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, showDocked, wide]);

	if (wide) {
		if (!showDocked) return null;
		return (
			<aside
				aria-label={title}
				className="flex h-full min-h-0 w-inspector shrink-0 flex-col border-l border-border bg-sidebar"
			>
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{title}</h2>
					<div className="flex shrink-0 items-center gap-1 touch:gap-2">
						{actions}
						<IconButton
							size="sm"
							label={closeLabel}
							icon={<X aria-hidden="true" />}
							onClick={onClose}
						/>
					</div>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
			</aside>
		);
	}

	if (!open) return null;

	return (
		<Drawer
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
			side={compact ? "bottom" : "right"}
			padded={false}
			title={title}
			actions={actions}
		>
			{children}
		</Drawer>
	);
}
