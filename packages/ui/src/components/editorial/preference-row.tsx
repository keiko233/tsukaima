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
		<div
			className={cn(
				"preference-row grid gap-x-4 gap-y-2 border-b border-border py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto]",
				align === "start" ? "items-start" : "items-center",
				className,
			)}
		>
			<div className="min-w-0">
				{htmlFor === undefined ? (
					<div id={labelId}>
						{label}
					</div>
				) : (
					<label id={labelId} htmlFor={htmlFor}>
						{label}
					</label>
				)}
				{hint != null && (
					<div id={hintId} className="mt-0.5 text-xs text-muted-foreground">
						{hint}
					</div>
				)}
			</div>
			<div className="min-w-0 sm:max-w-sm">{children}</div>
		</div>
	);
}
