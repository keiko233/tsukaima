"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
	Brain,
	CalendarClock,
	Inbox,
	MessageSquare,
	MoreHorizontal,
	Puzzle,
	Settings,
	SquareTerminal,
	Target,
	Terminal,
	Users,
	UsersRound,
	type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { EditorialPopover, EditorialPopoverContent, EditorialPopoverTrigger } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { authClient, authSessionQueryKey, authSessionQueryOptions } from "@/lib/auth";
import { usePinnedPlugins } from "@/lib/pinned-plugins";
import { applyTheme, getInitialTheme, subscribeTheme, type Theme } from "@/lib/theme";
import { m } from "@/paraglide/messages";
import { pluginRailIcon } from "../../(system)/_modules/plugin-groups";
import { LogPanel } from "./log-panel";
import { MoreMenu } from "./more-menu";
import { PluginPanelIconGlyph } from "./plugin-icon";

type RailDestination =
	| "/"
	| "/groups"
	| "/memories"
	| "/plugins"
	| "/requests"
	| "/settings"
	| "/goals"
	| "/tasks"
	| "/users"
	| "/workspace";

const RAIL_ITEM_CLASS =
	"relative grid size-9 place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-line2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring";
const RAIL_ACTIVE_CLASS = "bg-line2 text-ink";

const TAB_ITEM_CLASS =
	"relative flex min-h-11 flex-col items-center justify-center gap-0.5 text-[11px] text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";

function destinationActive(destination: RailDestination, pathname: string): boolean {
	if (destination === "/") return pathname === "/" || pathname.startsWith("/chat/");
	if (destination === "/workspace") {
		return pathname === "/workspace" || pathname.startsWith("/workspace/");
	}
	return pathname === destination || pathname.startsWith(`${destination}/`);
}

function RailBadge({ count }: { count: number }) {
	if (count <= 0) return null;
	return (
		<span className="absolute -top-0.5 -right-1 grid min-w-3.5 place-items-center rounded-full bg-ink px-1 font-mono text-[9px] leading-3.5 tabular-nums text-background">
			{count > 99 ? "99+" : count}
		</span>
	);
}

function OverdueDot() {
	return (
		<span aria-hidden="true" className="absolute top-1 right-1 size-1.5 rounded-full bg-warning" />
	);
}

function RailButton({
	active = false,
	icon: Icon,
	label,
	onClick,
	pressed,
}: {
	active?: boolean;
	icon: LucideIcon;
	label: string;
	onClick: () => void;
	pressed?: boolean;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			aria-pressed={pressed}
			title={label}
			onClick={onClick}
			className={cn(RAIL_ITEM_CLASS, active && RAIL_ACTIVE_CLASS)}
		>
			<Icon className="size-[18px]" aria-hidden="true" />
		</button>
	);
}

function RailLink({
	active,
	badge,
	icon,
	label,
	overdue = false,
	to,
}: {
	active: boolean;
	badge?: number;
	icon: LucideIcon;
	label: string;
	overdue?: boolean;
	to: RailDestination;
}) {
	const Icon = icon;
	return (
		<Link
			to={to}
			aria-current={active ? "page" : undefined}
			aria-label={label}
			title={label}
			className={cn(RAIL_ITEM_CLASS, active && RAIL_ACTIVE_CLASS)}
		>
			<Icon className="size-[18px]" aria-hidden="true" />
			{badge === undefined ? null : <RailBadge count={badge} />}
			{overdue ? <OverdueDot /> : null}
		</Link>
	);
}

function TabLink({
	active,
	badge,
	icon: Icon,
	label,
	to,
}: {
	active: boolean;
	badge?: number;
	icon: LucideIcon;
	label: string;
	to: RailDestination;
}) {
	return (
		<Link
			to={to}
			aria-current={active ? "page" : undefined}
			className={cn(TAB_ITEM_CLASS, active && "text-ink")}
		>
			<Icon className="size-5" aria-hidden="true" />
			{label}
			{badge !== undefined && badge > 0 ? (
				<span className="absolute top-1.5 left-1/2 ml-2 grid h-4 min-w-4 place-items-center rounded-full bg-ink px-1 font-mono text-[10px] text-background">
					{badge > 99 ? "99+" : badge}
				</span>
			) : null}
		</Link>
	);
}

/**
 * Primary navigation. At >=768px a vertical rail; below that a bottom tab bar (the shell decides
 * via `variant`). Both share the badge queries, log panel and "More" menu. The rail owns its own
 * scroll: when a short viewport cannot fit both groups, focusing a hidden destination scrolls
 * the rail instead of the shell, which must stay fixed.
 */
export function AppRail({ variant = "rail" }: { variant?: "rail" | "tabs" }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [logsOpen, setLogsOpen] = useState(false);
	const [moreOpen, setMoreOpen] = useState(false);
	const [theme, setTheme] = useState<Theme>(() => getInitialTheme());
	const session = useQuery(authSessionQueryOptions());
	const pendingRequests = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "pending" } }),
	);
	const scheduleSummary = useQuery(orpc.admin.schedules.summary.queryOptions({ input: {} }));
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const pinnedIds = usePinnedPlugins();
	const pinnedPlugins = useMemo(() => {
		const list = pluginsQuery.data ?? [];
		return pinnedIds
			.map((id) => list.find((plugin) => plugin.id === id && plugin.enabled === 1))
			.filter((plugin): plugin is NonNullable<typeof plugin> => plugin !== undefined);
	}, [pinnedIds, pluginsQuery.data]);
	const pendingCount = pendingRequests.data?.length ?? 0;
	const hasOverdue = (scheduleSummary.data?.overdue ?? 0) > 0;
	const signOut = useMutation({
		mutationFn: async () => {
			const { error } = await authClient.signOut();
			if (error !== null) throw error;
		},
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/login" });
		},
	});

	const toggleTheme = () => {
		const next = theme === "dark" ? "light" : "dark";
		setTheme(next);
		applyTheme(next);
	};

	useEffect(() => subscribeTheme(() => setTheme(getInitialTheme())), []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.key !== "`") return;
			event.preventDefault();
			setLogsOpen((value) => !value);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const tabs = variant === "tabs";
	const activePinnedId = pinnedPlugins.find(
		(plugin) =>
			pathname === `/plugins/${plugin.id}` || pathname.startsWith(`/plugins/${plugin.id}/`),
	)?.id;
	const moreContent = (
		<EditorialPopoverContent side={tabs ? "top" : "right"} align="end" className="w-56 p-2">
			<MoreMenu
				compact={tabs}
				onSignOut={() => signOut.mutate()}
				onToggleLogs={() => setLogsOpen((value) => !value)}
				onToggleTheme={toggleTheme}
				signingOut={signOut.isPending}
				theme={theme}
				username={session.data?.user.username ?? session.data?.user.name}
			/>
		</EditorialPopoverContent>
	);

	return (
		<>
			{tabs ? (
				<nav
					aria-label="Tsukaima"
					className="grid h-16 shrink-0 grid-cols-5 border-t border-border bg-rail"
				>
					<TabLink
						active={destinationActive("/", pathname)}
						icon={MessageSquare}
						label={m.tab_chats()}
						to="/"
					/>
					<TabLink
						active={destinationActive("/workspace", pathname)}
						icon={SquareTerminal}
						label={m.tab_workspace()}
						to="/workspace"
					/>
					<TabLink
						active={destinationActive("/tasks", pathname)}
						icon={CalendarClock}
						label={m.tab_tasks()}
						to="/tasks"
					/>
					<TabLink
						active={destinationActive("/plugins", pathname)}
						icon={Puzzle}
						label={m.nav_plugins()}
						to="/plugins"
					/>
					<EditorialPopover open={moreOpen} onOpenChange={setMoreOpen}>
						<EditorialPopoverTrigger
							aria-label={m.nav_more_short()}
							className={cn(TAB_ITEM_CLASS, moreOpen && "text-ink")}
						>
							<MoreHorizontal className="size-5" aria-hidden="true" />
							{m.nav_more_short()}
						</EditorialPopoverTrigger>
						{moreContent}
					</EditorialPopover>
				</nav>
			) : (
				<nav
					aria-label="Tsukaima"
					className="scrollbar-hide flex h-full w-[52px] shrink-0 flex-col items-center overflow-x-hidden overflow-y-auto border-r border-border bg-rail py-2"
				>
					<Link
						to="/"
						aria-label="Tsukaima"
						title="Tsukaima"
						className="grid size-8 shrink-0 place-items-center outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<img
							src="/brand/tsukaima-square.svg"
							alt=""
							className="size-8"
							width={32}
							height={32}
						/>
					</Link>

					<div className="scrollbar-hide mt-3 flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-x-hidden overflow-y-auto">
						<RailLink
							active={destinationActive("/", pathname)}
							icon={MessageSquare}
							label={m.tab_chats()}
							to="/"
						/>
						<RailLink
							active={destinationActive("/workspace", pathname)}
							icon={SquareTerminal}
							label={m.tab_workspace()}
							to="/workspace"
						/>
						<RailLink
							active={destinationActive("/goals", pathname)}
							icon={Target}
							label={m.tab_goals()}
							to="/goals"
						/>
						<RailLink
							active={destinationActive("/tasks", pathname)}
							icon={CalendarClock}
							label={m.tab_tasks()}
							overdue={hasOverdue}
							to="/tasks"
						/>
						<RailLink
							active={destinationActive("/users", pathname)}
							icon={UsersRound}
							label={m.tab_users()}
							to="/users"
						/>
						<RailLink
							active={destinationActive("/groups", pathname)}
							icon={Users}
							label={m.tab_groups()}
							to="/groups"
						/>
						<RailLink
							active={destinationActive("/requests", pathname)}
							badge={pendingCount}
							icon={Inbox}
							label={m.tab_requests()}
							to="/requests"
						/>
						<RailLink
							active={destinationActive("/memories", pathname)}
							icon={Brain}
							label={m.nav_memories()}
							to="/memories"
						/>
						<RailLink
							active={destinationActive("/plugins", pathname) && activePinnedId === undefined}
							icon={Puzzle}
							label={m.nav_plugins()}
							to="/plugins"
						/>

						{pinnedPlugins.length > 0 ? (
							<>
								<div aria-hidden="true" className="my-1.5 h-px w-5 shrink-0 bg-border" />
								{pinnedPlugins.map((plugin) => {
									const active = activePinnedId === plugin.id;
									return (
										<Link
											key={plugin.id}
											to="/plugins/$pluginId"
											params={{ pluginId: plugin.id }}
											aria-current={active ? "page" : undefined}
											aria-label={plugin.name}
											title={plugin.name}
											className={cn(RAIL_ITEM_CLASS, active && RAIL_ACTIVE_CLASS)}
										>
											<PluginPanelIconGlyph
												className="size-[18px]"
												icon={pluginRailIcon(plugin.id)}
											/>
											<span
												aria-hidden="true"
												className="absolute right-1 bottom-1 size-1.5 rounded-full bg-success"
											/>
										</Link>
									);
								})}
							</>
						) : null}
					</div>

					<div className="mt-1 flex w-full shrink-0 flex-col items-center gap-1">
						<RailLink
							active={destinationActive("/settings", pathname)}
							icon={Settings}
							label={m.nav_settings()}
							to="/settings"
						/>
						<RailButton
							active={logsOpen}
							icon={Terminal}
							label={`${m.logs_title()} (${m.logs_shortcut()})`}
							onClick={() => setLogsOpen((value) => !value)}
							pressed={logsOpen}
						/>
						<EditorialPopover open={moreOpen} onOpenChange={setMoreOpen}>
							<EditorialPopoverTrigger
								aria-label={m.nav_more()}
								title={m.nav_more()}
								className={cn(RAIL_ITEM_CLASS, moreOpen && RAIL_ACTIVE_CLASS)}
							>
								<MoreHorizontal className="size-[18px]" aria-hidden="true" />
							</EditorialPopoverTrigger>
							{moreContent}
						</EditorialPopover>
					</div>
				</nav>
			)}
			<LogPanel open={logsOpen} onClose={() => setLogsOpen(false)} />
		</>
	);
}
