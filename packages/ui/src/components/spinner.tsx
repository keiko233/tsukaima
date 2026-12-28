"use client";

import { LoaderCircle } from "lucide-react";
import { cn } from "../lib/utils.ts";

export interface SpinnerProps {
	size?: 14 | 16;
	label: string;
	showLabel?: boolean;
	className?: string;
}

export function Spinner({ size = 16, label, showLabel = false, className }: SpinnerProps) {
	return (
		<span
			role="status"
			{...(showLabel ? {} : { "aria-label": label })}
			className={cn("inline-flex items-center gap-1.5 text-sm text-muted-foreground", className)}
		>
			<LoaderCircle
				aria-hidden="true"
				className={cn("shrink-0 animate-spin text-muted-foreground", size === 14 ? "size-3.5" : "size-4")}
			/>
			{showLabel ? <span>{label}</span> : null}
		</span>
	);
}
