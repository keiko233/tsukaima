"use client";

import { Link } from "@tanstack/react-router";
import {
	Brain,
	Inbox,
	LogOut,
	Moon,
	Settings,
	Sun,
	Terminal,
	Users,
	UsersRound,
	type LucideIcon,
} from "lucide-react";
import { MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import type { Theme } from "@/lib/theme";

function MenuLink({
	icon: Icon,
	label,
	to,
}: {
	icon: LucideIcon;
	label: string;
	to: "/groups" | "/memories" | "/requests" | "/settings" | "/users";
}) {
	return <MenuItem icon={<Icon />} render={<Link to={to} />}>{label}</MenuItem>;
}

/** Contents of the "More" menu, shared by the desktop rail and the mobile tab bar. */
export function MoreMenu({
	compact,
	onSignOut,
	onToggleLogs,
	onToggleTheme,
	signingOut,
	theme,
	username,
}: {
	/** Mobile has no rail, so the menu also carries Requests, Users, Groups, Memories and Settings. */
	compact: boolean;
	onSignOut: () => void;
	onToggleLogs: () => void;
	onToggleTheme: () => void;
	signingOut: boolean;
	theme: Theme;
	username: string | undefined;
}) {
	return (
		<>
			<MenuGroup>
				<MenuGroupLabel className={username === undefined ? "sr-only" : undefined}>
					{username === undefined ? m.nav_more() : m.auth_signed_in_as({ username })}
				</MenuGroupLabel>
				{compact ? (
					<>
						<MenuLink icon={Inbox} label={m.tab_requests()} to="/requests" />
						<MenuLink icon={UsersRound} label={m.tab_users()} to="/users" />
						<MenuLink icon={Users} label={m.tab_groups()} to="/groups" />
						<MenuLink icon={Brain} label={m.nav_memories()} to="/memories" />
						<MenuLink icon={Settings} label={m.nav_settings()} to="/settings" />
					</>
				) : null}
				<MenuItem icon={<Terminal />} onSelect={onToggleLogs}>
					{m.logs_title()}
				</MenuItem>
				<MenuItem icon={theme === "dark" ? <Sun /> : <Moon />} onSelect={onToggleTheme}>
					{m.theme_toggle()}
				</MenuItem>
			</MenuGroup>
			<MenuSeparator />
			<MenuItem disabled={signingOut} icon={<LogOut />} onSelect={onSignOut}>
				{m.auth_sign_out()}
			</MenuItem>
		</>
	);
}
