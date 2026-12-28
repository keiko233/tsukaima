"use client";

import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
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

function isPluginDetailRoute(pathname: string): boolean {
	return (
		pathname.startsWith("/plugins/") &&
		pathname.length > "/plugins/".length &&
		pathname !== "/plugins/sticker-meme" &&
		!pathname.startsWith("/plugins/sticker-meme/")
	);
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
 * Primary WebUI v2 application frame (P-SH-01..04, P-SH-17, P-SH-29, IA-01..09).
 * Root uses `h-dvh overflow-clip`; only individual panes scroll.
 * On compact viewports, list vs detail visibility is driven strictly by `isDetail(pathname, search)`
 * from the URL — never by local pane state.
 */
export function AppFrame({ children }: { readonly children?: ReactNode }) {
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const search = useRouterState({
		select: (state) => state.location.search as Readonly<Record<string, unknown>>,
	});
	const mobile = useMediaQuery("(max-width: 767px)");
	const keyboardOpen = useVirtualKeyboardOpen(mobile);
	const destination = resolveDestination(pathname);
	const Sidebar = destination?.Sidebar;
	const hasSidebar = Sidebar !== undefined;
	const isDetail = destination?.isDetail(pathname, search) ?? false;

	const [paletteOpen, setPaletteOpen] = useState(false);
	const [logsOpen, setLogsOpen] = useState(false);

	const showSidebar = useCallback(() => {
		if (destination !== null) {
			void navigate(destination.to);
		}
	}, [destination, navigate]);
	const showContent = useCallback(() => {
		// Compact navigation is driven by URL (`isDetail`), so links/navigations handle showing main.
	}, []);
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

	const sidebarVisible = hasSidebar && (!mobile || !isDetail);
	const contentVisible = !hasSidebar || !mobile || isDetail;
	const fullBleed = isFullBleedRoute(pathname);
	const pluginOwnsMain = isPluginDetailRoute(pathname);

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
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						<ConnectionBanner />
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
							{pluginOwnsMain ? (
								<div
									className={cn(
										"flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background",
										!contentVisible && "hidden",
									)}
								>
									{children ?? <Outlet />}
								</div>
							) : (
								<main
									className={cn(
										"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
										!contentVisible && "hidden",
									)}
								>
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
							)}
						</div>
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
