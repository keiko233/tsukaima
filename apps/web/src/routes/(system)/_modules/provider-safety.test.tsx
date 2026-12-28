import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { aiProviderModelSchema, type AiProviderProfilePublic } from "@tsukaima/contracts";
import { ToastProvider, UnsavedChangesProvider } from "@tsukaima/ui";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, key: string) => (params?: Record<string, string | number>) => {
				if (key === "settings_personas_prompt_conflict") return "This prompt was changed elsewhere.";
				if (key === "settings_personas_prompt_show_latest") return "Show latest";
				if (key === "settings_personas_prompt_hide_latest") return "Hide latest";
				if (key === "settings_personas_prompt_latest_label") return "Latest on server";
				if (key === "settings_personas_prompt_draft_label") return "Your draft";
				if (key === "settings_provider_endpoint_changed_key")
					return "The address changed; enter the key again";
				if (key === "settings_provider_unsaved_count_one")
					return `${params?.count ?? 1} unsaved`;
				if (key === "settings_provider_unsaved_count_other")
					return `${params?.count ?? 0} unsaved`;
				if (key === "settings_ai_providers_profile_name") return "Name";
				if (key === "settings_ai_providers_enabled") return "Enabled";
				if (key === "hygiene_title") return "Data hygiene";
				if (key === "hygiene_loading") return "Loading…";
				if (key === "ui_retry") return "Retry";
				return key;
			},
		},
	),
}));

mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({ connected: true, disconnected: false, lastEventAt: null, retry: () => {} }),
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useOptionalToast: () => null,
	useToast: () => ({
		dismiss: () => {},
		error: () => "",
		info: () => "",
		loading: () => "",
		show: () => "",
		success: () => "",
		update: () => {},
	}),
}));

mock.module("@/lib/api", () => ({
	client: {},
	orpc: {
		admin: {
			hygiene: {
				status: {
					queryOptions: () => ({
						queryKey: ["admin", "hygiene", "status"],
						queryFn: async () => {
							throw new Error("hygiene status unavailable");
						},
						retry: false,
					}),
				},
			},
			settings: {
				get: {
					queryOptions: () => ({
						queryKey: ["admin", "settings", "get"],
						queryFn: async () => ({ availableModels: [] }),
						retry: false,
					}),
				},
			},
		},
	},
}));

const { ProviderDetailView } = await import("./provider-detail-view.tsx");
const { PromptEditorView } = await import("./prompt-editor-view.tsx");
const { DataHygieneCard } = await import("./data-hygiene-card.tsx");

function makeProfile(overrides: Partial<AiProviderProfilePublic> = {}): AiProviderProfilePublic {
	return {
		apiKeySource: "stored",
		apiMode: "openai-completions",
		baseUrl: "https://saved.example/v1",
		configured: true,
		enabled: true,
		enabledModelCount: 1,
		hasApiKey: true,
		id: "primary",
		kind: "openai-compatible",
		models: [aiProviderModelSchema.parse({ enabled: true, id: "chat-1" })],
		name: "Primary",
		providerId: "openai-compatible:primary",
		...overrides,
	};
}

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let domWindow: (Window & typeof globalThis) | undefined;

beforeEach(async () => {
	// @ts-expect-error jsdom ships no type declarations
	const { JSDOM } = (await import("jsdom")) as unknown as {
		JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
	};
	const { window: win } = new JSDOM("<!doctype html><body></body>", {
		url: "http://127.0.0.1:7420/",
	});
	domWindow = win;
	savedGlobals.clear();
	const setGlobal = (key: string, value: unknown) => {
		if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	};
	setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	setGlobal("window", win);
	setGlobal("document", win.document);
	for (const key of Object.getOwnPropertyNames(win).filter(
		(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
	)) {
		setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
	}
	if (!win.matchMedia) {
		win.matchMedia = () =>
			({
				matches: false,
				media: "",
				onchange: null,
				addEventListener: () => {},
				removeEventListener: () => {},
				addListener: () => {},
				removeListener: () => {},
				dispatchEvent: () => false,
			}) as MediaQueryList;
	}
	if (!win.ResizeObserver) {
		win.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
		setGlobal("ResizeObserver", win.ResizeObserver);
	}
});

afterEach(() => {
	for (const [key, desc] of savedGlobals) {
		if (desc === undefined) delete (globalThis as Record<string, unknown>)[key];
		else Object.defineProperty(globalThis, key, desc);
	}
	savedGlobals.clear();
	domWindow = undefined;
});

function setNativeValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const win = domWindow!;
	const proto =
		input instanceof win.HTMLTextAreaElement
			? win.HTMLTextAreaElement.prototype
			: win.HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new win.Event("input", { bubbles: true }));
	input.dispatchEvent(new win.Event("change", { bubbles: true }));
}

describe("settings safety regressions (S1, S3, S4)", () => {
	test("ProviderDetailView keeps dirty draft across Enabled toggle and refetch (P-SE-08, P-SE-51)", async () => {
		const container = domWindow!.document.createElement("div");
		domWindow!.document.body.appendChild(container);
		const root = createRoot(container);
		try {
			const render = (profile: AiProviderProfilePublic) =>
				act(() => {
					root.render(
						createElement(
							ToastProvider,
							null,
							createElement(
								UnsavedChangesProvider,
								null,
								createElement(ProviderDetailView, {
									busy: false,
									isNew: false,
									onBack: () => {},
									onDelete: async () => {},
									onDiscover: async () => ({ models: [], skippedCount: 0, warnings: [] }),
									onSave: async () => true,
									onToggleEnabled: async () => {},
									profile,
								}),
							),
						),
					);
				});

			await render(makeProfile({ enabled: true, name: "Primary" }));
			const nameLabel = [...container.querySelectorAll("label")].find(
				(el) => el.textContent === "Name",
			);
			const nameInput = domWindow!.document.getElementById(
				nameLabel?.getAttribute("for") ?? "",
			) as HTMLInputElement;
			expect(nameInput).toBeTruthy();
			await act(() => setNativeValue(nameInput, "Renamed Draft"));
			expect(nameInput.value).toBe("Renamed Draft");
			expect(container.textContent).toContain("1 unsaved");

			// Simulate immediate Enabled toggle + background refetch changing profile.enabled and server name.
			await render(makeProfile({ enabled: false, name: "Server Refetched" }));
			expect(nameInput.value).toBe("Renamed Draft");
			expect(container.textContent).toContain("1 unsaved");
		} finally {
			await act(() => root.unmount());
			container.remove();
		}
	});

	test("DataHygieneCard renders group title and ErrorState with retry on failure (P-SE-42)", async () => {
		const container = domWindow!.document.createElement("div");
		domWindow!.document.body.appendChild(container);
		const root = createRoot(container);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		try {
			await act(async () => {
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(DataHygieneCard),
					),
				);
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 60));
			});
			expect(container.textContent).toContain("Data hygiene");
			expect(container.textContent).toContain("hygiene status unavailable");
			expect(container.querySelector("button")?.textContent).toBeTruthy();
		} finally {
			await act(() => root.unmount());
			container.remove();
		}
	});

	test("PromptEditorView Show latest displays server text beside draft without overwriting draft (P-SE-55)", async () => {
		const container = domWindow!.document.createElement("div");
		domWindow!.document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(() => {
				root.render(
					createElement(
						UnsavedChangesProvider,
						null,
						createElement(PromptEditorView, {
							agentAccess: false,
							agentAccessPending: false,
							compact: false,
							conflict: true,
							defaultText: "Built in",
							label: "Chat prompt",
							onBack: () => {},
							onReset: () => {},
							onSave: async () => true,
							onShowLatest: () => {},
							onToggleAgentAccess: () => {},
							override: "Server latest v2",
							promptKey: "chat-system",
							saving: false,
						}),
					),
				);
			});

			const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(() => setNativeValue(textarea, "My unsaved draft"));
			expect(textarea.value).toBe("My unsaved draft");

			const showLatestBtn = [...container.querySelectorAll("button")].find((btn) =>
				btn.textContent?.includes("Show latest"),
			);
			expect(showLatestBtn).toBeDefined();
			await act(() => showLatestBtn?.click());

			// Draft stays untouched and server latest is shown beside it.
			expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
				"My unsaved draft",
			);
			expect(container.textContent).toContain("Latest on server");
			expect(container.textContent).toContain("Server latest v2");
		} finally {
			await act(() => root.unmount());
			container.remove();
		}
	});
});
