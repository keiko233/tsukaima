"use client";

import { Link, useRouterState } from "@tanstack/react-router";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";

type SettingsPath =
	| "/settings"
	| "/settings/models"
	| "/settings/policies"
	| "/settings/prompts"
	| "/settings/tools"
	| "/settings/memories"
	| "/settings/plugins"
	| "/settings/channels"
	| "/settings/upgrades"
	| "/settings/maintenance";

interface SettingsSection {
	readonly label: () => string;
	readonly to: SettingsPath;
}

const SECTION_GROUPS: ReadonlyArray<ReadonlyArray<SettingsSection>> = [
	[
		{ label: () => m.settings_tab_general(), to: "/settings" },
		{ label: () => m.settings_nav_models(), to: "/settings/models" },
		{ label: () => m.settings_nav_sessions(), to: "/settings/policies" },
		{ label: () => m.settings_nav_prompts(), to: "/settings/prompts" },
		{ label: () => m.settings_nav_tools(), to: "/settings/tools" },
		{ label: () => m.nav_memories(), to: "/settings/memories" },
	],
	[
		{ label: () => m.nav_plugins(), to: "/settings/plugins" },
		{ label: () => m.settings_nav_channels(), to: "/settings/channels" },
	],
	[
		{ label: () => m.settings_nav_updates(), to: "/settings/upgrades" },
		{ label: () => m.settings_tab_maintenance(), to: "/settings/maintenance" },
	],
];

function isActive(pathname: string, to: SettingsPath): boolean {
	if (to === "/settings") return pathname === "/settings" || pathname === "/settings/";
	return pathname === to || pathname.startsWith(`${to}/`);
}

export function SettingsSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	return (
		<nav aria-label={m.nav_settings()} className="flex min-h-0 flex-1 flex-col px-2.5 py-4">
			<h1 className="shrink-0 px-2.5 pb-3.5 text-[15px] font-semibold text-ink">
				{m.nav_settings()}
			</h1>
			<div className="min-h-0 flex-1 overflow-y-auto">
				{SECTION_GROUPS.map((group, index) => (
					<div key={group[0]?.to}>
						{index > 0 ? <div aria-hidden="true" className="mx-2.5 my-2.5 h-px bg-border" /> : null}
						<ul className="space-y-px">
							{group.map((section) => {
								const selected = isActive(pathname, section.to);
								return (
									<li key={section.to}>
										<Link
											to={section.to}
											aria-current={selected ? "page" : undefined}
											onClick={onNavigate}
											className={cn(
												"flex h-8 w-full items-center rounded-md px-2.5 text-[13px] outline-none transition-colors",
												"text-ink-soft hover:bg-line2/60 hover:text-ink focus-visible:bg-line2/60 focus-visible:text-ink",
												selected && "bg-line2 text-ink",
											)}
										>
											<span className="min-w-0 flex-1 truncate">{section.label()}</span>
										</Link>
									</li>
								);
							})}
						</ul>
					</div>
				))}
			</div>
		</nav>
	);
}

/** Pages that host a plugin control panel need more room than the default column. */
function isWidePage(pathname: string): boolean {
	return pathname.startsWith("/settings/plugins/") || pathname === "/settings/memories";
}

export function SettingsLayout({ children }: { readonly children: React.ReactNode }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const mobile = useMediaQuery("(max-width: 767px)");
	const detail = pathname !== "/settings" && pathname !== "/settings/";
	const showList = !mobile || !detail;
	const showDetail = !mobile || detail;
	return (
		<div className="flex min-h-0 flex-1 overflow-hidden">
			<aside
				className={cn(
					"min-h-0 shrink-0 flex-col bg-sidebar md:flex md:w-[232px] md:border-e md:border-border",
					showList ? "flex w-full" : "hidden",
				)}
			>
				<SettingsSidebar onNavigate={() => undefined} />
			</aside>
			<div
				className={cn(
					"min-h-0 min-w-0 flex-1 overflow-y-auto",
					showDetail ? "block" : "hidden md:block",
				)}
			>
				<div
					className={cn(
						"mx-auto flex min-h-full w-full flex-col px-4 pt-6 pb-16 sm:px-8 md:pt-10",
						isWidePage(pathname) ? "max-w-4xl" : "max-w-[720px]",
					)}
				>
					{children}
				</div>
			</div>
		</div>
	);
}
