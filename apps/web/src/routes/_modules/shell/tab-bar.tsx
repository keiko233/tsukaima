"use client";

import { Link, useRouterState } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { MOBILE_TAB_DESTINATIONS, type Destination } from "./destinations";

export const TAB_BAR_HEIGHT_CSS_VAR = "--tsukaima-tab-bar-height";

const TAB_ITEM_BASE =
	"relative flex min-h-12 flex-col items-center justify-center gap-0.5 text-xs font-medium outline-none transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function TabDestinationLink({
	destination,
	pathname,
}: {
	readonly destination: Destination;
	readonly pathname: string;
}) {
	const Icon = destination.icon;
	const active = destination.match(pathname);
	const badge = destination.useBadge ? destination.useBadge() : 0;

	return (
		<Link
			{...destination.to}
			aria-current={active ? "page" : undefined}
			className={cn(TAB_ITEM_BASE, active ? "text-accent-ink" : "text-muted-foreground")}
		>
			<Icon className="size-5.5 shrink-0" aria-hidden="true" />
			<span className="max-w-full truncate px-1">{destination.label()}</span>
			{badge > 0 ? (
				<span
					aria-label={String(badge)}
					className="absolute top-0.5 left-1/2 ml-2 grid h-4.5 min-w-4.5 place-items-center rounded-full bg-warning px-1 text-xs font-semibold text-background tabular-nums"
				>
					{badge > 99 ? "99+" : badge}
				</span>
			) : null}
		</Link>
	);
}

/**
 * Mobile bottom tab bar (IA-08): Inbox, Chats, Workspace, Tasks, More.
 * Stays visible on detail screens; hidden when the virtual keyboard is open.
 */
export function TabBar() {
	const navRef = useRef<HTMLElement | null>(null);
	const pathname = useRouterState({ select: (state) => state.location.pathname });

	useEffect(() => {
		const element = navRef.current;
		if (element === null || typeof document === "undefined") return;
		const rootStyle = document.documentElement.style;
		const publish = () => {
			rootStyle.setProperty(TAB_BAR_HEIGHT_CSS_VAR, `${Math.round(element.getBoundingClientRect().height)}px`);
		};
		publish();
		if (typeof ResizeObserver === "undefined") {
			return () => {
				rootStyle.removeProperty(TAB_BAR_HEIGHT_CSS_VAR);
			};
		}
		const observer = new ResizeObserver(publish);
		observer.observe(element);
		return () => {
			observer.disconnect();
			rootStyle.removeProperty(TAB_BAR_HEIGHT_CSS_VAR);
		};
	}, []);

	const moreActive =
		pathname === "/more" ||
		pathname.startsWith("/library") ||
		pathname.startsWith("/memories") ||
		pathname.startsWith("/contacts") ||
		pathname.startsWith("/users") ||
		pathname.startsWith("/groups") ||
		pathname.startsWith("/plugins") ||
		pathname.startsWith("/settings");

	return (
		<nav
			ref={navRef}
			aria-label={m.shell_main_nav()}
			className="grid shrink-0 grid-cols-5 border-t border-border bg-sidebar pt-1 pb-[max(20px,env(safe-area-inset-bottom))]"
		>
			{MOBILE_TAB_DESTINATIONS.map((destination) => (
				<TabDestinationLink
					key={destination.id}
					destination={destination}
					pathname={pathname}
				/>
			))}
			<Link
				to="/more"
				aria-current={moreActive ? "page" : undefined}
				className={cn(TAB_ITEM_BASE, moreActive ? "text-accent-ink" : "text-muted-foreground")}
			>
				<Menu className="size-5.5 shrink-0" aria-hidden="true" />
				<span className="max-w-full truncate px-1">{m.shell_nav_more()}</span>
			</Link>
		</nav>
	);
}
