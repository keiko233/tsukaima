import { createContext, useContext } from "react";

export interface ShellNavigation {
	mobile: boolean;
	showContent: () => void;
	showSidebar: () => void;
}

export const ShellNavigationContext = createContext<ShellNavigation>({
	mobile: false,
	showContent: () => {},
	showSidebar: () => {},
});

export function useShellNavigation(): ShellNavigation {
	return useContext(ShellNavigationContext);
}

export interface ShellActions {
	logsOpen: boolean;
	openPalette: () => void;
	setLogsOpen: (open: boolean) => void;
	toggleLogs: () => void;
}

export const ShellActionsContext = createContext<ShellActions>({
	logsOpen: false,
	openPalette: () => {},
	setLogsOpen: () => {},
	toggleLogs: () => {},
});

export function useShellActions(): ShellActions {
	return useContext(ShellActionsContext);
}
