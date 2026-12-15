"use client";

import type { ReactNode } from "react";
import { cn } from "@tsukaima/ui/lib/utils";

interface SystemPageHeaderProps {
	actions?: ReactNode;
	className?: string;
	/** Accepted for caller compatibility; page descriptions are no longer rendered. */
	description?: string;
	eyebrow?: ReactNode;
	meta?: ReactNode;
	tabs?: ReactNode;
	title: string;
}

export function SystemPageHeader({
	actions,
	className,
	eyebrow,
	meta,
	tabs,
	title,
}: SystemPageHeaderProps) {
	return (
		<header className={cn("mb-6 flex flex-col gap-3", className)}>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 flex-col gap-1">
					{eyebrow != null && <div className="text-xs text-muted-foreground">{eyebrow}</div>}
					<h1 className="text-[22px] leading-tight font-semibold text-ink">{title}</h1>
					{meta != null && (
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
							{meta}
						</div>
					)}
				</div>
				{actions != null && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
			</div>
			{tabs}
		</header>
	);
}

export function SystemPage({
	actions,
	children,
	description,
	eyebrow,
	fill = false,
	meta,
	tabs,
	title,
}: SystemPageHeaderProps & { children: ReactNode; fill?: boolean }) {
	const header = (
		<SystemPageHeader
			{...(eyebrow === undefined ? {} : { eyebrow })}
			{...(meta === undefined ? {} : { meta })}
			{...(actions === undefined ? {} : { actions })}
			{...(tabs === undefined ? {} : { tabs })}
			{...(description === undefined ? {} : { description })}
			title={title}
		/>
	);

	if (fill) {
		return (
			<div className="flex min-h-0 flex-1 flex-col">
				{header}
				<div className="flex min-h-0 flex-1 flex-col">{children}</div>
			</div>
		);
	}

	return (
		<div>
			{header}
			{children}
		</div>
	);
}
