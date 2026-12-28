"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
	Cpu,
	LogOut,
	Palette,
	RefreshCw,
	ScrollText,
	Search,
	Settings,
	SlidersHorizontal,
	Sparkles,
	Wrench,
} from "lucide-react";
import { useState } from "react";
import {
	Button,
	IconButton,
	Input,
	ListRow,
	SectionLabel,
	SidebarHeader,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { authClient, authSessionQueryKey } from "@/lib/auth";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	searchSettingsEntries,
	type SettingsRoutePath,
} from "../../../(system)/_modules/settings-search-index";
import { useShellActions } from "../shell-navigation";
import type { Destination } from "./types";

function iconForRoute(to: SettingsRoutePath) {
	switch (to) {
		case "/settings/models":
			return <Cpu />;
		case "/settings/sessions":
			return <SlidersHorizontal />;
		case "/settings/personas":
			return <Sparkles />;
		case "/settings/tools":
			return <Wrench />;
		case "/settings/system":
			return <RefreshCw />;
		case "/settings/appearance":
			return <Palette />;
	}
}

function SettingsDestinationSidebar({ onNavigate }: { onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const { logsOpen, openPalette, toggleLogs } = useShellActions();
	const { disconnected } = useConnection();
	const guard = useUnsavedGuard();
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [query, setQuery] = useState("");

	const signOut = useMutation({
		mutationFn: async () => {
			const { error } = await authClient.signOut();
			if (error !== null) throw error;
		},
		onError: (error) =>
			toast.error(m.settings_browser_sign_out_failed(), { description: errorMessage(error) }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/login" });
		},
	});

	const isActive = (target: string) => pathname === target || pathname.startsWith(`${target}/`);
	const trimmedQuery = query.trim();
	const searchResults = trimmedQuery.length > 0 ? searchSettingsEntries(trimmedQuery) : [];

	return (
		<nav aria-label={m.shell_nav_settings()} className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_settings()}
				actions={
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						className="md:hidden"
						icon={<Search />}
					/>
				}
			>
				<Input
					type="search"
					size="sm"
					value={query}
					onValueChange={setQuery}
					aria-label={m.settings_search_placeholder()}
					placeholder={m.settings_search_placeholder()}
					leadingIcon={<Search aria-hidden="true" />}
				/>
			</SidebarHeader>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{trimmedQuery.length > 0 ? (
					searchResults.length === 0 ? (
						<p className="px-3 py-6 text-center text-sm text-muted-foreground">
							{m.settings_search_empty()}
						</p>
					) : (
						<ul className="flex flex-col gap-0.5 pt-2">
							{searchResults.map((entry) => (
								<ListRow
									key={entry.id}
									variant="item"
									selected={isActive(entry.to) && entry.field === undefined}
									leading={
										<span className="flex size-8 items-center justify-center rounded-lg bg-sunk text-ink-soft [&_svg]:size-4">
											{iconForRoute(entry.to)}
										</span>
									}
									title={entry.title()}
									description={entry.group()}
									render={
										<Link
											to={entry.to}
											onClick={() => {
												setQuery("");
												onNavigate();
											}}
										/>
									}
								/>
							))}
						</ul>
					)
				) : (
					<>
						<SectionLabel>{m.shell_settings_group_tsukaima()}</SectionLabel>
						<ul className="flex flex-col gap-0.5">
							<ListRow
								variant="nav"
								selected={isActive("/settings/models")}
								leading={<Cpu />}
								title={m.shell_settings_models()}
								render={<Link to="/settings/models" onClick={onNavigate} />}
							/>
							<ListRow
								variant="nav"
								selected={isActive("/settings/sessions")}
								leading={<SlidersHorizontal />}
								title={m.shell_settings_sessions()}
								render={<Link to="/settings/sessions" onClick={onNavigate} />}
							/>
							<ListRow
								variant="nav"
								selected={isActive("/settings/personas")}
								leading={<Sparkles />}
								title={m.shell_settings_personas()}
								render={<Link to="/settings/personas" onClick={onNavigate} />}
							/>
							<ListRow
								variant="nav"
								selected={isActive("/settings/tools")}
								leading={<Wrench />}
								title={m.shell_settings_tools()}
								render={<Link to="/settings/tools" onClick={onNavigate} />}
							/>
						</ul>

						<SectionLabel>{m.shell_settings_group_system()}</SectionLabel>
						<ul className="flex flex-col gap-0.5">
							<ListRow
								variant="nav"
								selected={isActive("/settings/system")}
								leading={<RefreshCw />}
								title={m.shell_settings_system()}
								render={<Link to="/settings/system" onClick={onNavigate} />}
							/>
							<ListRow
								variant="nav"
								selected={logsOpen}
								leading={<ScrollText />}
								title={m.shell_settings_logs()}
								render={
									<Button
										variant="ghost"
										className="justify-start border-0 font-normal"
										aria-pressed={logsOpen}
										onClick={() => toggleLogs()}
									/>
								}
							/>
						</ul>

						<SectionLabel>{m.shell_settings_group_browser()}</SectionLabel>
						<ul className="flex flex-col gap-0.5">
							<ListRow
								variant="nav"
								selected={isActive("/settings/appearance")}
								leading={<Palette />}
								title={m.shell_settings_browser()}
								render={<Link to="/settings/appearance" onClick={onNavigate} />}
							/>
							<ListRow
								variant="nav"
								leading={<LogOut />}
								title={m.shell_settings_sign_out()}
								render={
									<Button
										variant="ghost"
										className="justify-start border-0 font-normal"
										disabled={disconnected || signOut.isPending}
										onClick={() => guard.run(() => signOut.mutate())}
									/>
								}
							/>
						</ul>
					</>
				)}
			</div>
		</nav>
	);
}

export const settingsDestination: Destination = {
	id: "settings",
	icon: Settings,
	label: () => m.shell_nav_settings(),
	to: { to: "/settings" },
	match: (pathname) => pathname === "/settings" || pathname.startsWith("/settings/"),
	isDetail: (pathname) => pathname !== "/settings" && pathname !== "/settings/",
	Sidebar: SettingsDestinationSidebar,
};
