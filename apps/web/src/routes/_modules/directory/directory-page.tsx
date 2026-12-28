"use client";

import { useRouterState } from "@tanstack/react-router";
import { ChevronLeft, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@tsukaima/ui/components/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { resolveDestination } from "../shell/destinations";
import { useShellNavigation } from "../shell/admin-shell";

export function DirectoryEmptyState({
	description,
	icon: Icon,
	title,
}: {
	description: string;
	icon: LucideIcon;
	title: string;
}) {
	const { mobile, showSidebar } = useShellNavigation();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const destination = resolveDestination(pathname);
	const showBack = mobile && destination !== null && destination.isDetail(pathname);

	return (
		<div className="grid h-full place-items-center px-6">
			<div className="flex max-w-xs flex-col items-center text-center">
				<Icon className="size-5 text-muted-foreground" aria-hidden="true" />
				<h1 className="mt-3 text-base font-semibold text-ink">{title}</h1>
				<p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
				{showBack ? (
					<Button
						variant="secondary"
						size="sm"
						leadingIcon={<ChevronLeft />}
						className="mt-4"
						onClick={showSidebar}
					>
						{destination.label()}
					</Button>
				) : null}
			</div>
		</div>
	);
}

export function DirectoryDetailPage({
	children,
	footer,
	leading,
	subtitle,
	title,
	trailing,
}: {
	children: ReactNode;
	footer?: ReactNode;
	leading?: ReactNode;
	subtitle?: string;
	title: string;
	trailing?: ReactNode;
}) {
	const { mobile, showSidebar } = useShellNavigation();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const backLabel = resolveDestination(pathname)?.label() ?? m.shell_back();

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="min-h-0 flex-1 overflow-y-auto">
			<div className="mx-auto w-full max-w-3xl px-4 py-4 sm:px-6 sm:py-5">
				{mobile ? (
					<Button variant="ghost" size="sm" onClick={showSidebar} leadingIcon={<ChevronLeft />} className="mb-2 -ml-1 h-7 px-1.5 text-xs">
						{backLabel}
					</Button>
				) : null}
				<header className="flex min-w-0 items-start gap-3 border-b border-border pb-4">
					{leading}
					<div className="min-w-0 flex-1">
						<h1 className="truncate text-xl font-semibold text-ink">{title}</h1>
						{subtitle ? (
							<p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
								{subtitle}
							</p>
						) : null}
					</div>
					{trailing}
				</header>
				<div className="flex flex-col gap-4 pt-4">{children}</div>
			</div>
			</div>
			{footer === undefined ? null : (
				<div className="flex shrink-0 gap-2 border-t border-border bg-sidebar px-4 py-3 sm:px-6">
					{footer}
				</div>
			)}
		</div>
	);
}

export function DetailSection({
	children,
	className,
	title,
}: {
	children: ReactNode;
	className?: string;
	title: string;
}) {
	return (
		<section className={className}>
			<h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
			<div className="mt-2 rounded-xl border border-border bg-card px-4 py-1.5">{children}</div>
		</section>
	);
}

export function DetailField({
	label,
	mono = false,
	value,
}: {
	label: string;
	mono?: boolean;
	value: string;
}) {
	return (
		<div className="flex items-start justify-between gap-4 border-b border-border py-1.5 text-sm last:border-b-0">
			<span className="shrink-0 text-muted-foreground">{label}</span>
			<span
				className={cn("min-w-0 break-all text-right text-ink", mono && "font-mono text-xs")}
			>
				{value}
			</span>
		</div>
	);
}
