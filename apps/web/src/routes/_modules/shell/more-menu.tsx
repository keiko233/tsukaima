"use client";

import { Link } from "@tanstack/react-router";
import {
	Brain,
	LogOut,
	Moon,
	Puzzle,
	Settings,
	Sun,
	Terminal,
	Users,
	UsersRound,
	type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { EditorialPopoverClose, EditorialPopoverTitle } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import type { Theme } from "@/lib/theme";

const ITEM_CLASS =
	"flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-start text-[13px] text-ink outline-none hover:bg-line2 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function MenuLink({
	icon: Icon,
	label,
	to,
}: {
	icon: LucideIcon;
	label: string;
	to: "/groups" | "/settings" | "/settings/memories" | "/settings/plugins" | "/users";
}) {
	return (
		<EditorialPopoverClose render={<Link to={to} />} className={ITEM_CLASS}>
			<Icon className="size-4 text-muted-foreground" aria-hidden="true" />
			{label}
		</EditorialPopoverClose>
	);
}

function MenuButton({
	children,
	disabled,
	icon: Icon,
	onClick,
}: {
	children: ReactNode;
	disabled?: boolean;
	icon: LucideIcon;
	onClick: () => void;
}) {
	return (
		<EditorialPopoverClose disabled={disabled} onClick={onClick} className={ITEM_CLASS}>
			<Icon className="size-4 text-muted-foreground" aria-hidden="true" />
			{children}
		</EditorialPopoverClose>
	);
}

/** Contents of the "More" popover, shared by the desktop rail and the mobile tab bar. */
export function MoreMenu({
	compact,
	onSignOut,
	onToggleLogs,
	onToggleTheme,
	signingOut,
	theme,
	username,
}: {
	/** Mobile has no rail, so the menu also carries Users, Groups and Settings. */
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
			<EditorialPopoverTitle className="sr-only">{m.nav_more()}</EditorialPopoverTitle>
			{username === undefined ? null : (
				<div className="truncate px-2 pb-2 text-xs text-muted-foreground">
					{m.auth_signed_in_as({ username })}
				</div>
			)}
			<div className={cn("flex flex-col gap-0.5", username !== undefined && "border-t border-border pt-1.5")}>
				{compact ? (
					<>
						<MenuLink icon={UsersRound} label={m.tab_users()} to="/users" />
						<MenuLink icon={Users} label={m.tab_groups()} to="/groups" />
					</>
				) : null}
				<MenuLink icon={Puzzle} label={m.nav_plugins()} to="/settings/plugins" />
				<MenuLink icon={Brain} label={m.nav_memories()} to="/settings/memories" />
				{compact ? <MenuLink icon={Settings} label={m.nav_settings()} to="/settings" /> : null}
				<MenuButton icon={Terminal} onClick={onToggleLogs}>
					{m.logs_title()}
				</MenuButton>
				<MenuButton icon={theme === "dark" ? Sun : Moon} onClick={onToggleTheme}>
					{m.theme_toggle()}
				</MenuButton>
			</div>
			<div className="mt-1 border-t border-border pt-1.5">
				<MenuButton disabled={signingOut} icon={LogOut} onClick={onSignOut}>
					{m.auth_sign_out()}
				</MenuButton>
			</div>
		</>
	);
}
