"use client";

import { Outlet, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { useMediaQuery } from "../hooks/use-media-query";
import { CommandPaletteHost } from "../palette/command-palette-host";
import { AppRail } from "./app-rail";
import { ConnectionBanner } from "./connection-banner";
import { resolveDestination } from "./destinations";
import { LogDock } from "./log-dock";
import { PluginOverlayHost } from "./plugin-overlay-host";
import { ShellActionsContext, ShellNavigationContext } from "./shell-navigation";
import { SidebarFrame } from "./sidebar-frame";
import { TabBar } from "./tab-bar";

type MobilePane = "content" | "sidebar";

function isEditableElement(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
	return target.isContentEditable;
}

function useVirtualKeyboardOpen(enabled: boolean): boolean {
	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!enabled || typeof window === "undefined") {
			setOpen(false);
			return;
		}
		const viewport = window.visualViewport;
		if (!viewport) return;

		const update = () => {
			const shrunk = viewport.height < window.innerHeight * 0.75;
			setOpen(shrunk && isEditableElement(document.activeElement));
		};

		viewport.addEventListener("resize", update);
		document.addEventListener("focusin", update);
		document.addEventListener("focusout", update);
		return () => {
			viewport.removeEventListener("resize", update);
			document.removeEventListener("focusin", update);
			document.removeEventListener("focusout", update);
		};
	}, [enabled]);

	return open;
}

function isFullBleedRoute(pathname: string): boolean {
	return (
		pathname === "/" ||
		pathname === "/more" ||
		pathname.startsWith("/chat/") ||
		pathname.startsWith("/inbox") ||
		pathname.startsWith("/workspace") ||
		pathname.startsWith("/tasks") ||
		pathname.startsWith("/goals") ||
		pathname.startsWith("/contacts") ||
		pathname.startsWith("/users") ||
		pathname.startsWith("/groups") ||
		pathname.startsWith("/requests") ||
		pathname.startsWith("/library") ||
		pathname.startsWith("/memories") ||
		pathname.startsWith("/plugins") ||
		pathname.startsWith("/settings") ||
		pathname.startsWith("/dev/components")
	);
}

/**
 * Primary WebUI v2 application frame (P-SH-01..04, IA-01..09).
 * Root uses `h-dvh overflow-clip`; only individual panes scroll.
 */
export function AppFrame({ children }: { readonly children?: ReactNode }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const mobile = useMediaQuery("(max-width: 767px)");
	const keyboardOpen = useVirtualKeyboardOpen(mobile);
	const destination = resolveDestination(pathname);
	const Sidebar = destination?.Sidebar;
	const hasSidebar = Sidebar !== undefined;
	const isDetail = destination?.isDetail(pathname) ?? false;

	const [mobilePane, setMobilePane] = useState<MobilePane>(() =>
		isDetail ? "content" : "sidebar",
	);
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [logsOpen, setLogsOpen] = useState(false);

	useEffect(() => {
		if (mobile && hasSidebar) {
			setMobilePane(isDetail ? "content" : "sidebar");
		}
	}, [hasSidebar, isDetail, mobile, pathname]);

	const showSidebar = useCallback(() => setMobilePane("sidebar"), []);
	const showContent = useCallback(() => setMobilePane("content"), []);
	const openPalette = useCallback(() => setPaletteOpen(true), []);
	const toggleLogs = useCallback(() => setLogsOpen((current) => !current), []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey)) return;
			if (event.key === "`") {
				event.preventDefault();
				setLogsOpen((current) => !current);
				return;
			}
			if (event.key.toLowerCase() === "k" && !paletteOpen) {
				event.preventDefault();
				setPaletteOpen(true);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [paletteOpen]);

	const navigation = useMemo(
		() => ({ mobile, showContent, showSidebar }),
		[mobile, showContent, showSidebar],
	);

	const actions = useMemo(
		() => ({ logsOpen, openPalette, setLogsOpen, toggleLogs }),
		[logsOpen, openPalette, toggleLogs],
	);

	const sidebarVisible = hasSidebar && (!mobile || mobilePane === "sidebar");
	const contentVisible = !hasSidebar || !mobile || mobilePane === "content";
	const fullBleed = isFullBleedRoute(pathname);

	return (
		<ShellActionsContext.Provider value={actions}>
			<ShellNavigationContext.Provider value={navigation}>
				<div
					className={cn(
						"flex h-dvh min-h-0 overflow-clip bg-background text-ink",
						mobile && "flex-col",
					)}
				>
					{mobile ? null : <AppRail />}
					<div className="flex min-h-0 min-w-0 flex-1">
						{hasSidebar && Sidebar ? (
							<SidebarFrame
								label={destination.label()}
								mobile={mobile}
								visible={sidebarVisible}
							>
								<Sidebar onNavigate={showContent} />
							</SidebarFrame>
						) : null}
						<main
							className={cn(
								"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
								!contentVisible && "hidden",
							)}
						>
							<ConnectionBanner />
							{fullBleed ? (
								(children ?? <Outlet />)
							) : (
								<div className="min-h-0 flex-1 overflow-y-auto">
									<div className="mx-auto w-full max-w-4xl px-4 py-4 sm:px-6 sm:py-5">
										{children ?? <Outlet />}
									</div>
								</div>
							)}
						</main>
					</div>
					{mobile && !keyboardOpen ? <TabBar /> : null}
					<LogDock open={logsOpen} onClose={() => setLogsOpen(false)} />
					<CommandPaletteHost
						open={paletteOpen}
						onOpenChange={setPaletteOpen}
						logsOpen={logsOpen}
						onToggleLogs={toggleLogs}
					/>
					<PluginOverlayHost />
				</div>
			</ShellNavigationContext.Provider>
		</ShellActionsContext.Provider>
	);
}
