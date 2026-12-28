"use client";

import {
	Ban,
	CalendarClock,
	Check,
	CircleHelp,
	Clock,
	Hand,
	LoaderCircle,
	Pause,
	X,
	type LucideIcon,
} from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export type StatusKey =
	| "run"
	| "wait"
	| "ok"
	| "bad"
	| "pause"
	| "queue"
	| "plan"
	| "off"
	| "unknown"
	| "on";

export const STATUS_KEYS: readonly StatusKey[] = [
	"run",
	"wait",
	"ok",
	"bad",
	"pause",
	"queue",
	"plan",
	"off",
	"unknown",
	"on",
];

export const statusMessages: Record<StatusKey, string> = {
	run: "Running",
	wait: "Needs you",
	ok: "Done",
	bad: "Failed",
	pause: "Paused",
	queue: "Queued",
	plan: "Scheduled",
	off: "Cancelled",
	unknown: "Uncertain",
	on: "Connected",
};

export type StatusMessages = typeof statusMessages;

const STATUS_META: Record<
	StatusKey,
	{
		readonly icon: LucideIcon;
		readonly badgeClass: string;
		readonly iconClass: string;
		readonly spin?: boolean;
	}
> = {
	run: {
		icon: LoaderCircle,
		badgeClass: "bg-accent-soft text-accent-ink",
		iconClass: "text-accent-ink",
		spin: true,
	},
	wait: {
		icon: Hand,
		badgeClass: "bg-warning-soft text-warning",
		iconClass: "text-warning",
	},
	ok: {
		icon: Check,
		badgeClass: "bg-success-soft text-success",
		iconClass: "text-success",
	},
	bad: {
		icon: X,
		badgeClass: "bg-destructive-soft text-destructive",
		iconClass: "text-destructive",
	},
	pause: {
		icon: Pause,
		badgeClass: "bg-sunk text-muted-foreground",
		iconClass: "text-muted-foreground",
	},
	queue: {
		icon: Clock,
		badgeClass: "bg-sunk text-muted-foreground",
		iconClass: "text-muted-foreground",
	},
	plan: {
		icon: CalendarClock,
		badgeClass: "bg-sunk text-muted-foreground",
		iconClass: "text-muted-foreground",
	},
	off: {
		icon: Ban,
		badgeClass: "bg-sunk text-muted-foreground",
		iconClass: "text-muted-foreground",
	},
	unknown: {
		icon: CircleHelp,
		badgeClass: "bg-warning-soft text-warning",
		iconClass: "text-warning",
	},
	on: {
		icon: Check,
		badgeClass: "bg-success-soft text-success",
		iconClass: "text-success",
	},
};

const ICON_SIZE_CLASS: Record<14 | 16 | 18 | 20, string> = {
	14: "size-3.5",
	16: "size-4",
	18: "size-4.5",
	20: "size-5",
};

export interface StatusBadgeProps extends HTMLAttributes<HTMLSpanElement> {
	state: StatusKey;
	label?: ReactNode;
	labels?: Partial<StatusMessages>;
}

export function StatusBadge({ state, label, labels, className, ...rest }: StatusBadgeProps) {
	const t = useMessages("status", statusMessages, labels);
	const meta = STATUS_META[state];
	const Icon = meta.icon;
	return (
		<span
			{...rest}
			data-status={state}
			className={cn(
				"inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap",
				meta.badgeClass,
				className,
			)}
		>
			<Icon
				aria-hidden="true"
				strokeWidth={2.25}
				className={cn("size-3 shrink-0", meta.spin && "animate-spin")}
			/>
			<span>{label ?? t(state)}</span>
		</span>
	);
}

export interface StatusIconProps extends HTMLAttributes<HTMLSpanElement> {
	state: StatusKey;
	size?: 14 | 16 | 18 | 20;
	label?: string;
	labels?: Partial<StatusMessages>;
}

export function StatusIcon({
	state,
	size = 16,
	label,
	labels,
	className,
	"aria-hidden": ariaHidden,
	...rest
}: StatusIconProps) {
	const t = useMessages("status", statusMessages, labels);
	const meta = STATUS_META[state];
	const Icon = meta.icon;
	const decorative = ariaHidden === true || ariaHidden === "true" || label === "";
	const accessibleName = decorative ? undefined : (label ?? t(state));
	return (
		<span
			{...rest}
			data-status={state}
			role={decorative ? undefined : "img"}
			aria-label={accessibleName}
			aria-hidden={decorative ? true : undefined}
			className={cn("inline-flex shrink-0 items-center justify-center", meta.iconClass, className)}
		>
			<Icon
				aria-hidden="true"
				strokeWidth={2}
				className={cn(ICON_SIZE_CLASS[size], meta.spin && "animate-spin")}
			/>
		</span>
	);
}
