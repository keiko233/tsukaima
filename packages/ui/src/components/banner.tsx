"use client";

import { AlertTriangle, CircleAlert, Info } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export type BannerTone = "info" | "warning" | "danger";

export interface BannerProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
	tone: BannerTone;
	title?: ReactNode;
	children?: ReactNode;
	action?: ReactNode;
	variant?: "bar" | "block";
}

const TONE_META: Record<
	BannerTone,
	{ bg: string; iconClass: string; Icon: typeof Info }
> = {
	info: { bg: "bg-accent-soft", iconClass: "text-accent-ink", Icon: Info },
	warning: { bg: "bg-warning-soft", iconClass: "text-warning", Icon: AlertTriangle },
	danger: { bg: "bg-destructive-soft", iconClass: "text-destructive", Icon: CircleAlert },
};

export function Banner({
	tone,
	title,
	children,
	action,
	variant = "block",
	className,
	...rest
}: BannerProps) {
	const { bg, iconClass, Icon } = TONE_META[tone];
	const role = tone === "danger" ? "alert" : "status";

	if (variant === "bar") {
		return (
			<div
				{...rest}
				role={role}
				className={cn(
					"flex min-h-10 shrink-0 items-center justify-between gap-3 px-4 py-1.5 text-sm text-ink touch:min-h-11",
					bg,
					className,
				)}
			>
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<Icon aria-hidden="true" className={cn("size-4 shrink-0", iconClass)} />
					<div className="min-w-0 flex-1 wrap-anywhere">
						{title != null ? <span className="font-medium">{title}</span> : null}
						{title != null && children != null ? <span className="ms-2 text-ink-soft">{children}</span> : children}
					</div>
				</div>
				{action != null ? <div className="shrink-0">{action}</div> : null}
			</div>
		);
	}

	return (
		<div
			{...rest}
			role={role}
			className={cn(
				"flex items-start justify-between gap-4 rounded-xl p-4 text-ink",
				bg,
				className,
			)}
		>
			<div className="flex min-w-0 flex-1 items-start gap-2.5">
				<Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", iconClass)} />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
					{title != null ? <div className="text-base font-semibold text-ink">{title}</div> : null}
					{children != null ? <div className="text-sm text-ink-soft">{children}</div> : null}
				</div>
			</div>
			{action != null ? <div className="shrink-0 self-center">{action}</div> : null}
		</div>
	);
}
