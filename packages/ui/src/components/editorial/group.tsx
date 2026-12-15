"use client";

import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

export interface EditorialGroupProps {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
	className?: string;
	/** Draws the body as one bordered, rounded block of rows (settings style). */
	framed?: boolean;
}

export function EditorialGroup({
	title,
	description,
	actions,
	children,
	className,
	framed = false,
}: EditorialGroupProps) {
	const hasHeader = title != null || description != null || actions != null;
	return (
		<section className={cn("flex flex-col gap-2.5", className)}>
			{hasHeader && (
				<header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<div className="min-w-0">
						{title != null && (
							<h3 className="text-[13px] font-medium text-muted-foreground">{title}</h3>
						)}
						{description != null && (
							<p className="text-xs text-muted-foreground">{description}</p>
						)}
					</div>
					{actions != null && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
				</header>
			)}
			{/* The block owns the inline inset; the rows own their own block spacing. */}
			<div className={cn("min-w-0", framed && "rounded-xl border border-border px-4")}>
				{children}
			</div>
		</section>
	);
}
