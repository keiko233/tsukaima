"use client";

import type { ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

export interface PreferenceRowProps {
	label: ReactNode;
	hint?: ReactNode;
	htmlFor?: string;
	labelId?: string;
	hintId?: string;
	align?: "center" | "start";
	children: ReactNode;
	className?: string;
}

export function PreferenceRow({
	label,
	hint,
	htmlFor,
	labelId,
	hintId,
	align = "center",
	children,
	className,
}: PreferenceRowProps) {
	return (
		<div className={cn("preference-row @container border-b border-border last:border-b-0", className)}>
			<div
				className={cn(
					"grid gap-x-4 gap-y-2 py-3",
					// The row's own width decides the layout: the sidebar eats viewport width, so a
					// viewport breakpoint still squeezes the label. Under the threshold the control
					// stacks below the label instead of overflowing the row.
					"@min-[34rem]:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]",
					align === "start" ? "items-start" : "items-center",
				)}
			>
				<div className="min-w-0 break-words">
					{htmlFor === undefined ? (
						<div id={labelId}>{label}</div>
					) : (
						<label id={labelId} htmlFor={htmlFor}>
							{label}
						</label>
					)}
					{hint != null && (
						<div id={hintId} className="mt-0.5 text-xs break-words text-muted-foreground">
							{hint}
						</div>
					)}
				</div>
				<div className="min-w-0">{children}</div>
			</div>
		</div>
	);
}
