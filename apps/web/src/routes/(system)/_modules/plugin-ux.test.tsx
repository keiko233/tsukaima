import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { definePluginUi, PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import type { PluginRow } from "@/lib/api";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy<Record<string, () => string>>(
		{},
		{
			get: (_target, prop) => () => String(prop),
		},
	),
}));

const { readPinnedPlugins, setPinnedPlugins, togglePinnedPlugin } =
	await import("@/lib/pinned-plugins");
const { PanelHost, PluginCapabilitiesSection } = await import("./plugin-detail-sections");
const { isPluginPinnable, pluginRailIcon, pluginStatusPresentation, pluginSurface, sortPluginsByProblem } =
	await import("./plugin-groups");

function makePluginRow(overrides: Partial<PluginRow> = {}): PluginRow {
	return {
		apiVersion: "1",
		config: {},
		configSchema: undefined,
		enabled: 1,
		id: "test-plugin",
		kind: "builtin",
		modelProviders: [],
		name: "Test Plugin",
		permissions: ["ui.panel"],
		rpcMethods: [],
		runMode: "host",
		secretKeys: [],
		secretsSet: [],
		status: null,
		tools: [],
		ui: [],
		version: "0.1.0",
		...overrides,
	};
}

function fakeI18n(): PluginI18n {
	return {
		formatDate: (value) => String(value),
		formatNumber: (value) => String(value),
		locale: "en",
		locales: ["en"],
		t: (key) => key,
	};
}

function makeSummary(row: PluginRow): PluginSummary {
	return {
		apiVersion: row.apiVersion,
		config: row.config,
		configSchema: row.configSchema,
		enabled: row.enabled,
		id: row.id,
		kind: row.kind,
		name: row.name,
		permissions: row.permissions,
		runMode: row.runMode,
		secretKeys: row.secretKeys,
		secretsSet: row.secretsSet,
		status: row.status,
		version: row.version,
	};
}

describe("plugin surface classification", () => {
	test("classifies workbench, channel, and extension plugins accurately", () => {
		const deviceControl = makePluginRow({ id: "device-control", name: "Device Control" });
		const stickerMeme = makePluginRow({ id: "sticker-meme", name: "Sticker Meme" });
		const onebot = makePluginRow({
			id: "onebot-napcat",
			name: "OneBot",
			permissions: ["channel.manage", "channel.interact", "ui.panel"],
		});
		const imageGen = makePluginRow({
			id: "image-generation",
			modelProviders: ["image"],
			name: "Image Generation",
		});
		const thirdParty = makePluginRow({
			id: "community-helper",
			kind: "third-party",
			name: "Community Helper",
		});

		expect(pluginSurface(deviceControl)).toBe("workbench");
		expect(isPluginPinnable(deviceControl)).toBe(true);
		expect(pluginRailIcon(deviceControl.id)).toBe("monitor-smartphone");

		expect(pluginSurface(stickerMeme)).toBe("workbench");
		expect(isPluginPinnable(stickerMeme)).toBe(true);
		expect(pluginRailIcon(stickerMeme.id)).toBe("sticker");

		expect(pluginSurface(onebot)).toBe("channel");
		expect(isPluginPinnable(onebot)).toBe(false);
		expect(pluginRailIcon(onebot.id)).toBe("plug");

		expect(pluginSurface(imageGen)).toBe("extension");
		expect(isPluginPinnable(imageGen)).toBe(false);
		expect(pluginRailIcon(imageGen.id)).toBe("image");

		expect(pluginSurface(thirdParty)).toBe("extension");
		expect(isPluginPinnable(thirdParty)).toBe(false);
		expect(pluginRailIcon(thirdParty.id)).toBe("puzzle");
	});
});

describe("pinned plugins store", () => {
	const originalWindow = globalThis.window;
	const storage = new Map<string, string>();

	beforeEach(() => {
		storage.clear();
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: {
				addEventListener: () => {},
				localStorage: {
					getItem: (key: string) => storage.get(key) ?? null,
					setItem: (key: string, value: string) => {
						storage.set(key, value);
					},
				},
				removeEventListener: () => {},
			},
			writable: true,
		});
		setPinnedPlugins(["device-control"]);
	});

	afterEach(() => {
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: originalWindow,
			writable: true,
		});
	});

	test("deduplicates entries and toggles pinned state", () => {
		setPinnedPlugins(["device-control", "sticker-meme", "device-control", ""]);
		expect(readPinnedPlugins()).toEqual(["device-control", "sticker-meme"]);

		expect(togglePinnedPlugin("mcp")).toBe(true);
		expect(readPinnedPlugins()).toEqual(["device-control", "sticker-meme", "mcp"]);

		expect(togglePinnedPlugin("sticker-meme")).toBe(false);
		expect(readPinnedPlugins()).toEqual(["device-control", "mcp"]);
	});
});

describe("PluginCapabilitiesSection", () => {
	test("renders capabilities inside a collapsed details disclosure", () => {
		const row = makePluginRow({
			permissions: ["ui.panel", "rpc.call"],
			tools: ["device.tap", "device.snapshot"],
		});
		const html = renderToStaticMarkup(<PluginCapabilitiesSection plugin={row} />);
		expect(html).toContain("<details");
		expect(html).not.toContain("<details open");
		expect(html).toContain("(4)");
		expect(html).toContain("device.tap");
		expect(html).toContain("ui.panel");
	});

	test("returns empty markup when plugin has no capabilities", () => {
		const row = makePluginRow({
			modelProviders: [],
			permissions: [],
			rpcMethods: [],
			tools: [],
		});
		expect(renderToStaticMarkup(<PluginCapabilitiesSection plugin={row} />)).toBe("");
	});
});

describe("PanelHost", () => {
	const multiPanelUi = definePluginUi({
		layout: "wide",
		panels: [
			{
				component: () => <div data-panel="first">First Panel Body</div>,
				icon: "plug",
				id: "first",
				title: () => "First",
			},
			{
				component: () => <div data-panel="second">Second Panel Body</div>,
				icon: "settings",
				id: "second",
				title: () => "Second",
			},
		],
		sidebar: { mode: "panels" },
		surface: "workbench",
	});

	test("renders selected panel without duplicate tab strip when hideTabs is true", () => {
		const row = makePluginRow({ id: "mcp", name: "MCP" });
		const html = renderToStaticMarkup(
			<PluginPanelProvider
				value={{
					config: { save: async () => {}, saving: false, secretsSet: [], value: {} },
					i18n: fakeI18n(),
					navigation: {
						activePanelId: "second",
						setActivePanelId: () => {},
						setSubView: () => {},
						subView: undefined,
					},
					notify: { error: () => {}, info: () => {}, success: () => {} },
					plugin: makeSummary(row),
					refresh: async () => {},
					rpc: { call: async <T,>() => ({}) as T },
					status: null,
				}}
			>
				<PanelHost activePanelId="second" hideTabs plugin={row} ui={multiPanelUi} />
			</PluginPanelProvider>,
		);

		expect(html).toContain("Second Panel Body");
		expect(html).not.toContain("First Panel Body");
		expect(html).not.toContain('role="tablist"');
	});

	test("renders editorial tab strip when hideTabs is false on multi-panel plugins", () => {
		const row = makePluginRow({ id: "mcp", name: "MCP" });
		const html = renderToStaticMarkup(
			<PluginPanelProvider
				value={{
					config: { save: async () => {}, saving: false, secretsSet: [], value: {} },
					i18n: fakeI18n(),
					notify: { error: () => {}, info: () => {}, success: () => {} },
					plugin: makeSummary(row),
					refresh: async () => {},
					rpc: { call: async <T,>() => ({}) as T },
					status: null,
				}}
			>
				<PanelHost activePanelId="first" hideTabs={false} plugin={row} ui={multiPanelUi} />
			</PluginPanelProvider>,
		);

		expect(html).toContain("First Panel Body");
		expect(html).toContain('role="tablist"');
		expect(html).toContain("Second");
	});
});

describe("plugin sorting and status mapping", () => {
	test("sorts error, warning, and stale plugins before healthy and disabled ones", () => {
		const now = Date.now();
		const healthy = makePluginRow({
			id: "alpha-ok",
			name: "Alpha OK",
			status: { level: "ok", updatedAt: new Date(now).toISOString() },
		});
		const disabled = makePluginRow({
			enabled: 0,
			id: "beta-off",
			name: "Beta Off",
			status: { level: "error", updatedAt: new Date(now).toISOString() },
		});
		const stale = makePluginRow({
			id: "gamma-stale",
			name: "Gamma Stale",
			status: { level: "ok", staleAfterMs: 1000, updatedAt: new Date(now - 5000).toISOString() },
		});
		const warning = makePluginRow({
			id: "delta-warn",
			name: "Delta Warn",
			status: { level: "warning", updatedAt: new Date(now).toISOString() },
		});
		const errored = makePluginRow({
			id: "epsilon-err",
			name: "Epsilon Err",
			status: { level: "error", updatedAt: new Date(now).toISOString() },
		});

		const sorted = sortPluginsByProblem([healthy, disabled, stale, warning, errored]);
		expect(sorted.map((item) => item.id)).toEqual([
			"epsilon-err",
			"delta-warn",
			"gamma-stale",
			"alpha-ok",
			"beta-off",
		]);
		expect(pluginStatusPresentation(disabled)).toBeNull();
		expect(pluginStatusPresentation(errored)?.state).toBe("bad");
		expect(pluginStatusPresentation(warning)?.state).toBe("wait");
		expect(pluginStatusPresentation(stale)?.state).toBe("unknown");
		expect(pluginStatusPresentation(stale)?.label).toBe("plugins_status_stale");
		expect(pluginStatusPresentation(healthy)?.state).toBe("on");
	});
});
