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
		<section className={cn("pt-1", className)}>
			{hasHeader && (
				<header className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						{title != null && (
							<h3 className="text-[13px] font-medium text-muted-foreground">
								{title}
							</h3>
						)}
						{description != null && (
							<p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
						)}
					</div>
					{actions != null && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
				</header>
			)}
			<div
				className={cn(
					hasHeader && "pt-2.5",
					framed && "rounded-xl border border-border [&>.preference-row]:px-4",
				)}
			>
				{children}
			</div>
		</section>
	);
}
