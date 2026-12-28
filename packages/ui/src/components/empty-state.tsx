"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
	icon?: ReactNode;
	title: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
}

export function EmptyState({
	icon,
	title,
	description,
	action,
	className,
	...rest
}: EmptyStateProps) {
	return (
		<div
			{...rest}
			className={cn(
				"flex flex-col items-center justify-center gap-3 p-6 text-center",
				className,
			)}
		>
			{icon != null ? (
				<span
					aria-hidden="true"
					className="inline-flex shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-6"
				>
					{icon}
				</span>
			) : null}
			<div className="flex min-w-0 max-w-full flex-col items-center gap-1 wrap-anywhere">
				<div className="text-base font-semibold text-ink">{title}</div>
				{description != null ? (
					<p className="max-w-[280px] text-sm text-muted-foreground">{description}</p>
				) : null}
			</div>
			{action != null ? <div className="flex items-center justify-center">{action}</div> : null}
		</div>
	);
}
