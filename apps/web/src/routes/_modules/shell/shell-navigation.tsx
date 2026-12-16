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
