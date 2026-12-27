import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LocaleProvider, UnsavedChangesProvider } from "@tsukaima/ui";
import { routeTree } from "./route-tree.gen";
import { initializeLocale } from "./lib/locale";
import { initializeTheme } from "./lib/theme";
import { ToastProvider } from "./lib/toast";
import { buildUiMessages } from "./lib/ui-messages";
import { getLocale } from "@/paraglide/runtime";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./app.css";

initializeTheme();
initializeLocale();

// Defer 303 CJK @font-face declarations off the critical render-blocking stylesheet so initial
// paint uses ~20 kB gzipped CSS while unicode-range WOFF2 subsets hydrate right after first frame.
const loadDeferredCjkFonts = () => {
	void Promise.all([
		import("@fontsource/noto-sans-sc/400.css"),
		import("@fontsource/noto-sans-sc/500.css"),
		import("@fontsource/noto-sans-sc/600.css"),
	]);
};
if (typeof window !== "undefined") {
	if ("requestIdleCallback" in window) {
		window.requestIdleCallback(loadDeferredCjkFonts);
	} else {
		requestAnimationFrame(() => setTimeout(loadDeferredCjkFonts, 0));
	}
}

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
});

const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}

const uiMessages = buildUiMessages();

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<LocaleProvider locale={getLocale()} messages={uiMessages}>
				<ToastProvider>
					<UnsavedChangesProvider>
						<RouterProvider router={router} />
					</UnsavedChangesProvider>
				</ToastProvider>
			</LocaleProvider>
		</QueryClientProvider>
	</StrictMode>,
);
