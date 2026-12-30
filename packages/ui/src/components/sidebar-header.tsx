"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface SidebarHeaderProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
	title: ReactNode;
	actions?: ReactNode;
	children?: ReactNode;
}

export function SidebarHeader({
	title,
	actions,
	children,
	className,
	...rest
}: SidebarHeaderProps) {
	return (
		<div
			{...rest}
			className={cn("flex shrink-0 flex-col gap-2.5 p-3 pb-2", className)}
		>
			<div className="flex min-h-8 items-center justify-between gap-2 ps-1">
				<h2 className="min-w-0 truncate text-lg font-semibold text-ink">{title}</h2>
				{actions != null ? (
					<div className="flex shrink-0 items-center gap-1 touch:gap-2">{actions}</div>
				) : null}
			</div>
			{children}
		</div>
	);
}

export interface SectionLabelProps extends HTMLAttributes<HTMLDivElement> {
	count?: ReactNode;
	children: ReactNode;
}

export function SectionLabel({ count, children, className, ...rest }: SectionLabelProps) {
	return (
		<div
			{...rest}
			className={cn(
				"flex items-center justify-between gap-2 px-3 pt-3.5 pb-1 text-xs font-medium text-muted-foreground",
				className,
			)}
		>
			<span className="min-w-0 truncate">{children}</span>
			{count != null ? <span className="shrink-0 tabular-nums">{count}</span> : null}
		</div>
	);
}

export interface SectionBandProps extends HTMLAttributes<HTMLDivElement> {
	count?: ReactNode;
	children: ReactNode;
}

export function SectionBand({ count, children, className, ...rest }: SectionBandProps) {
	return (
		<div
			{...rest}
			className={cn(
				"flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-sunk px-6 text-xs font-medium text-muted-foreground max-md:px-4",
				className,
			)}
		>
			<span className="min-w-0 truncate">{children}</span>
			{count != null ? <span className="shrink-0 tabular-nums">{count}</span> : null}
		</div>
	);
}
