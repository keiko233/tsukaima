"use client";

import {
	Collapsible,
	CollapsiblePanel,
	CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import { ChevronRight } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export const settingsGroupMessages = {
	itemCount: "{count} items",
	modifiedCount: "{count} changed",
};

export type SettingsGroupMessages = typeof settingsGroupMessages;

export interface SettingsGroupProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
}

export function SettingsGroup({
	title,
	description,
	actions,
	children,
	className,
	...rest
}: SettingsGroupProps) {
	const hasHeader = title != null || description != null || actions != null;
	return (
		<section {...rest} className={cn("flex flex-col gap-2", className)}>
			{hasHeader ? (
				<header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<div className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
						{title != null ? (
							<h3 className="text-base font-semibold text-ink">{title}</h3>
						) : null}
						{description != null ? (
							<p className="text-sm text-muted-foreground">{description}</p>
						) : null}
					</div>
					{actions != null ? (
						<div className="flex flex-wrap items-center gap-2">{actions}</div>
					) : null}
				</header>
			) : null}
			<div className="min-w-0 overflow-clip rounded-xl border border-border bg-card">
				{children}
			</div>
		</section>
	);
}

export interface SettingsMoreRowProps {
	label: ReactNode;
	count: number;
	modifiedCount?: number;
	open?: boolean;
	defaultOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	labels?: Partial<SettingsGroupMessages>;
	className?: string;
	children: ReactNode;
}

export function SettingsMoreRow({
	label,
	count,
	modifiedCount = 0,
	open,
	defaultOpen = false,
	onOpenChange,
	labels,
	className,
	children,
}: SettingsMoreRowProps) {
	const t = useMessages("settingsGroup", settingsGroupMessages, labels);
	return (
		<Collapsible
			defaultOpen={defaultOpen}
			{...(open === undefined ? {} : { open })}
			{...(onOpenChange === undefined ? {} : { onOpenChange: (next) => onOpenChange(next) })}
			className={cn("border-b border-border last:border-b-0", className)}
		>
			<CollapsibleTrigger className="group flex min-h-12 w-full touch:min-h-11 items-center gap-2 px-4 text-start transition-colors duration-120 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring">
				<ChevronRight
					aria-hidden="true"
					className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-120 group-data-open:rotate-90"
				/>
				<span className="inline-flex min-w-0 flex-1 flex-wrap items-center gap-2">
					<span className="text-base font-medium text-ink">{label}</span>
					{modifiedCount > 0 ? (
						<span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent-ink">
							<span
								aria-hidden="true"
								className="size-1.5 shrink-0 rounded-full bg-accent-ink"
							/>
							<span>{t("modifiedCount", { count: modifiedCount })}</span>
						</span>
					) : null}
				</span>
				<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
					{t("itemCount", { count })}
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="border-t border-border bg-card">
				{children}
			</CollapsiblePanel>
		</Collapsible>
	);
}
