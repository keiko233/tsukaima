"use client";

import { useEffect, useState, type HTMLAttributes } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export const skeletonMessages = {
	loading: "Loading",
};

export type SkeletonMessages = typeof skeletonMessages;

export type SkeletonVariant = "rows" | "text" | "tiles" | "form";

export interface SkeletonProps extends HTMLAttributes<HTMLDivElement> {
	variant?: SkeletonVariant;
	count?: number;
	label?: string;
	/** Delay before appearing to prevent flashes (C-SKL-01: 150ms default). */
	delayMs?: number;
	labels?: Partial<SkeletonMessages>;
}

const ROW_WIDTHS = [
	["w-3/5", "w-2/5"],
	["w-1/2", "w-1/3"],
	["w-2/3", "w-1/2"],
	["w-3/4", "w-2/5"],
] as const;

export function Skeleton({
	variant = "rows",
	count = 4,
	label,
	delayMs = 150,
	labels,
	className,
	...rest
}: SkeletonProps) {
	const t = useMessages("skeleton", skeletonMessages, labels);
	const [visible, setVisible] = useState(delayMs <= 0);

	useEffect(() => {
		if (delayMs <= 0) {
			setVisible(true);
			return;
		}
		const timer = setTimeout(() => setVisible(true), delayMs);
		return () => clearTimeout(timer);
	}, [delayMs]);

	const items = Array.from({ length: Math.max(1, count) }, (_, index) => index);

	return (
		<div
			{...rest}
			role="status"
			aria-busy="true"
			aria-label={label ?? t("loading")}
			className={cn(
				"w-full min-w-0",
				!visible && "invisible",
				visible && "motion-safe:animate-pulse",
				className,
			)}
		>
			{variant === "rows" ? (
				<div className="flex flex-col gap-5">
					{items.map((index) => {
						const [w1, w2] = ROW_WIDTHS[index % ROW_WIDTHS.length] ?? ["w-3/5", "w-2/5"];
						return (
							<div key={index} className="flex items-center gap-3">
								<span aria-hidden="true" className="size-8 shrink-0 rounded-sm bg-border" />
								<div className="flex min-w-0 flex-1 flex-col gap-1.5">
									<span aria-hidden="true" className={cn("h-3 rounded-sm bg-border", w1)} />
									<span aria-hidden="true" className={cn("h-2.5 rounded-sm bg-border", w2)} />
								</div>
							</div>
						);
					})}
				</div>
			) : null}
			{variant === "text" ? (
				<div className="flex flex-col gap-2.5">
					{items.map((index) => {
						const widths = ["w-full", "w-5/6", "w-4/6", "w-11/12"] as const;
						return (
							<span
								key={index}
								aria-hidden="true"
								className={cn("h-3 rounded-sm bg-border", widths[index % widths.length])}
							/>
						);
					})}
				</div>
			) : null}
			{variant === "tiles" ? (
				<div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
					{items.map((index) => (
						<span key={index} aria-hidden="true" className="aspect-square rounded-sm bg-border" />
					))}
				</div>
			) : null}
			{variant === "form" ? (
				<div className="flex flex-col gap-4">
					{items.map((index) => (
						<div key={index} className="flex flex-col gap-2">
							<span aria-hidden="true" className="h-3 w-1/4 rounded-sm bg-border" />
							<span aria-hidden="true" className="h-8 w-full rounded-sm bg-border" />
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
