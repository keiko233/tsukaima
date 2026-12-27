"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface KeyValueItem {
	id: string;
	label: ReactNode;
	value: ReactNode;
	mono?: boolean;
	title?: string;
}

export interface KeyValueProps extends HTMLAttributes<HTMLDListElement> {
	items: readonly KeyValueItem[];
}

export function KeyValue({ items, className, ...rest }: KeyValueProps) {
	return (
		<dl
			{...rest}
			className={cn("flex flex-col [&+&]:border-t [&+&]:border-border [&+&]:pt-2", className)}
		>
			{items.map((item) => {
				const tooltip =
					item.title ?? (typeof item.value === "string" || typeof item.value === "number" ? String(item.value) : undefined);
				return (
					<div
						key={item.id}
						className="flex min-w-0 items-baseline justify-between gap-4 py-1.5 text-sm"
					>
						<dt className="shrink-0 text-muted-foreground">{item.label}</dt>
						<dd
							title={tooltip}
							tabIndex={tooltip ? 0 : undefined}
							className={cn(
								"min-w-0 truncate text-end text-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
								item.mono && "font-mono tabular-nums",
							)}
						>
							{item.value}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}
