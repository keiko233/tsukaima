"use client";

import { useNavigate } from "@tanstack/react-router";
import { Kbd, PageHeader, type PageHeaderAction } from "@tsukaima/ui";
import { useEffect, useRef, type ReactNode } from "react";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";
import type { InboxKindFilter } from "./inbox-helpers";

export function InboxDetailShell({
	actions,
	children,
	focusHeadingToken,
	kindFilter,
	meta,
	title,
}: {
	readonly actions?: readonly PageHeaderAction[];
	readonly children: ReactNode;
	readonly focusHeadingToken?: string;
	readonly kindFilter: InboxKindFilter;
	readonly meta?: readonly ReactNode[];
	readonly title: ReactNode;
}) {
	const { mobile } = useShellNavigation();
	const navigate = useNavigate();
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (focusHeadingToken === undefined) return;
		const heading = containerRef.current?.querySelector<HTMLElement>("h1");
		if (heading) {
			heading.setAttribute("tabindex", "-1");
			heading.focus();
		}
	}, [focusHeadingToken]);

	const handleBack = () => {
		void navigate({
			to: "/inbox",
			search: kindFilter === "all" ? {} : { kind: kindFilter },
		});
	};

	return (
		<div ref={containerRef} className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader
				title={title}
				{...(meta === undefined ? {} : { meta })}
				{...(actions === undefined ? {} : { actions })}
				{...(mobile ? { back: { label: m.inbox_title(), onBack: handleBack } } : {})}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="flex max-w-reading flex-col gap-6 px-6 py-6 max-md:px-4 max-md:py-4">
					{children}
				</div>
			</div>
		</div>
	);
}

export function InboxShortcutHints({
	allowLabel,
	denyLabel,
	showAllow = true,
	showDeny = true,
}: {
	readonly allowLabel?: string;
	readonly denyLabel?: string;
	readonly showAllow?: boolean;
	readonly showDeny?: boolean;
}) {
	return (
		<div
			aria-hidden="true"
			className="flex flex-wrap items-center gap-1.5 ps-2 text-xs text-muted-foreground touch:hidden"
		>
			{showAllow ? (
				<>
					<Kbd keys="A" />
					<span>{allowLabel ?? m.inbox_hint_allow()}</span>
				</>
			) : null}
			{showDeny ? (
				<>
					<Kbd keys="D" />
					<span>{denyLabel ?? m.inbox_hint_deny()}</span>
				</>
			) : null}
			<Kbd keys="J" />
			<span>{m.inbox_hint_next()}</span>
		</div>
	);
}
