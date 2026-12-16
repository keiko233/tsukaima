"use client";

import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@tsukaima/sdk/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";

type SettingsPath =
	| "/settings/general"
	| "/settings/models"
	| "/settings/policies"
	| "/settings/prompts"
	| "/settings/upgrades"
	| "/settings/maintenance";

interface SettingsSection {
	readonly label: () => string;
	readonly to: SettingsPath;
}

const SECTION_GROUPS: ReadonlyArray<ReadonlyArray<SettingsSection>> = [
	[{ label: () => m.settings_tab_general(), to: "/settings/general" }],
	[
		{ label: () => m.settings_nav_models(), to: "/settings/models" },
		{ label: () => m.settings_nav_sessions(), to: "/settings/policies" },
		{ label: () => m.settings_nav_prompts(), to: "/settings/prompts" },
	],
	[
		{ label: () => m.settings_nav_updates(), to: "/settings/upgrades" },
		{ label: () => m.settings_tab_maintenance(), to: "/settings/maintenance" },
	],
];

function isActive(pathname: string, to: SettingsPath): boolean {
	if (to === "/settings/general") {
		return (
			pathname === "/settings" || pathname === "/settings/" || pathname === "/settings/general"
		);
	}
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
												selected && "bg-line2 font-medium text-ink",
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

/** Content container for /settings/*; the sidebar is now unified inside AdminShell. */
export function SettingsLayout({ children }: { readonly children: React.ReactNode }) {
	const { mobile, showSidebar } = useShellNavigation();
	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col px-4 pt-6 pb-16 sm:px-8 md:pt-10">
				{mobile ? (
					<Button
						className="mb-3 -ml-2 self-start"
						leadingIcon={<ArrowLeft />}
						onClick={showSidebar}
						size="sm"
						variant="ghost"
					>
						{m.nav_settings()}
					</Button>
				) : null}
				{children}
			</div>
		</div>
	);
}
