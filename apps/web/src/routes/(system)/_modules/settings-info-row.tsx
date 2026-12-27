"use client";

import { PreferenceRow, cn } from "@tsukaima/ui";
import type { ReactNode } from "react";

/** Read-only label/value row for framed settings groups. */
export function InfoRow({
	children,
	hint,
	label,
	mono = false,
	tone,
}: {
	children: ReactNode;
	hint?: ReactNode;
	label: ReactNode;
	mono?: boolean;
	tone?: "warning" | "error";
}) {
	return (
		<PreferenceRow className="text-[13px] text-ink" label={label} {...(hint == null ? {} : { hint })}>
			<div
				className={cn(
					"min-w-0 text-end break-words",
					mono && "font-mono tabular-nums",
					tone === "warning" ? "text-warning" : tone === "error" ? "text-destructive" : "text-muted-foreground",
				)}
			>
				{children}
			</div>
		</PreferenceRow>
	);
}
