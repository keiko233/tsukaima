import { describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

let mockPathname = "/chat/s-1";
let mockWide = true;

// Module mocks outlive this file, so keep every export that other tests import.
const actualRouter = { ...(await import("@tanstack/react-router")) };

mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({ children, ...props }: Record<string, unknown>) => <a {...props}>{children as never}</a>,
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
		select({ location: { pathname: mockPathname } }),
}));
mock.module("@/lib/api", () => ({
	client: {},
	logLevels: ["debug", "info", "warn", "error"],
	orpc: {},
}));
mock.module("@/plugins/registry", () => ({
	pluginOverlayLoader: () => undefined,
	pluginUiLoader: () => undefined,
}));
mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => () => String(prop),
		},
	),
}));
mock.module("../hooks/use-media-query", () => ({
	useMediaQuery: (query: string) => (query.includes("1200px") ? mockWide : false),
}));

const {
	Inspector,
	getInspectorOpen,
	readDockedInspectorOpen,
	readOverlayInspectorOpen,
	resetInspectorStoreForTests,
	setInspectorOpen,
	useInspectorToggle,
} = await import("./inspector-frame");

async function withJsdom(run: (win: Window & typeof globalThis) => Promise<void>) {
	// @ts-expect-error jsdom ships no type declarations
	const { JSDOM } = (await import("jsdom")) as unknown as {
		JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
	};
	const { window: win } = new JSDOM("<!doctype html><body></body>", {
		url: "http://127.0.0.1:7420/",
	});
	const prev = new Map<string, PropertyDescriptor | undefined>();
	const setGlobal = (key: string, value: unknown) => {
		if (!prev.has(key)) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	};
	setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	setGlobal("window", win);
	setGlobal("document", win.document);
	setGlobal("localStorage", win.localStorage);
	setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
		setTimeout(() => cb(Date.now()), 0),
	);
	setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	setGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	for (const key of Object.getOwnPropertyNames(win).filter(
		(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
	)) {
		setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
	}

	try {
		await run(win);
	} finally {
		resetInspectorStoreForTests();
		for (const [key, desc] of prev.entries()) {
			if (desc === undefined) Reflect.deleteProperty(globalThis, key);
			else Object.defineProperty(globalThis, key, desc);
		}
		win.close();
	}
}

describe("inspector shared state (P-SH-04)", () => {
	test("docked state persists while overlay drawer/sheet state starts closed and is never stored", async () => {
		await withJsdom(async (win) => {
			resetInspectorStoreForTests();
			mockPathname = "/chat/s-1";
			mockWide = true;

			// Default docked state is open.
			expect(readDockedInspectorOpen("chats")).toBe(true);
			expect(readOverlayInspectorOpen("chats")).toBe(false);

			// Persists docked close to localStorage.
			setInspectorOpen("chats", true, false);
			expect(win.localStorage.getItem("tsukaima.webui.panel.chats.v1")).toBe("0");
			expect(getInspectorOpen("chats", true)).toBe(false);

			// Docked open preference never opens overlay state.
			setInspectorOpen("chats", true, true);
			expect(win.localStorage.getItem("tsukaima.webui.panel.chats.v1")).toBe("1");
			expect(getInspectorOpen("chats", false)).toBe(false);

			// Toggling overlay state does not write localStorage.
			win.localStorage.removeItem("tsukaima.webui.panel.chats.v1");
			setInspectorOpen("chats", false, true);
			expect(getInspectorOpen("chats", false)).toBe(true);
			expect(win.localStorage.getItem("tsukaima.webui.panel.chats.v1")).toBeNull();
		});
	});

	test("useInspectorToggle takes no args and stays synced with Inspector close and Escape", async () => {
		await withJsdom(async (win) => {
			resetInspectorStoreForTests();
			mockPathname = "/chat/s-1";
			mockWide = true;

			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const root = createRoot(container);
			let latestToggle: ReturnType<typeof useInspectorToggle> | undefined;

			function Harness() {
				const action = useInspectorToggle();
				latestToggle = action;
				return (
					<div>
						<button
							type="button"
							data-testid="toggle"
							aria-pressed={action.pressed}
							onClick={() => action.onSelect?.()}
						>
							{action.label}
						</button>
						<Inspector title="Session panel">
							<div>Panel body</div>
						</Inspector>
					</div>
				);
			}

			try {
				await act(async () => root.render(<Harness />));
				expect(latestToggle?.pressed).toBe(true);
				expect(container.querySelector("aside")).not.toBeNull();

				// Clicking header toggle closes the docked inspector.
				await act(async () => {
					(container.querySelector('[data-testid="toggle"]') as HTMLButtonElement).click();
				});
				expect(latestToggle?.pressed).toBe(false);
				expect(container.querySelector("aside")).toBeNull();

				// Toggle back open, then close via Escape.
				await act(async () => {
					(container.querySelector('[data-testid="toggle"]') as HTMLButtonElement).click();
				});
				expect(container.querySelector("aside")).not.toBeNull();
				await act(async () => {
					win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }));
				});
				expect(latestToggle?.pressed).toBe(false);
				expect(container.querySelector("aside")).toBeNull();

				// Crossing below 1200 px keeps overlay closed even when docked is open.
				setInspectorOpen("chats", true, true);
				mockWide = false;
				await act(async () => root.render(<Harness />));
				expect(latestToggle?.pressed).toBe(false);
				expect(readOverlayInspectorOpen("chats")).toBe(false);
			} finally {
				await act(async () => root.unmount());
			}
		});
	});
});
