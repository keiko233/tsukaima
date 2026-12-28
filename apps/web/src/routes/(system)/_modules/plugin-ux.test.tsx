import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { definePluginUi, PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import { PageHeader, SettingsGroup } from "@tsukaima/ui";
import type { PluginRow } from "@/lib/api";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy<Record<string, (params?: Record<string, unknown>) => string>>(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) =>
				params === undefined ? String(prop) : `${String(prop)}:${JSON.stringify(params)}`,
		},
	),
}));

const { readPinnedPlugins, setPinnedPlugins, togglePinnedPlugin } =
	await import("@/lib/pinned-plugins");
const { PanelBoundary, PanelHost, PluginCapabilitiesSection } =
	await import("./plugin-detail-sections");
const { PluginAboutView } = await import("./plugin-about-view");
const {
	isPluginPinnable,
	pluginGroup,
	pluginNeedsAttention,
	pluginRailIcon,
	pluginRunModeLabel,
	pluginStatusPresentation,
	pluginSurface,
	sortPluginsFixed,
} = await import("./plugin-groups");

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

describe("plugin groups, icons, and pinning (P-PL-20, P-PL-21)", () => {
	test("assigns fixed groups from manifest independently of runtime state", () => {
		const onebot = makePluginRow({
			id: "onebot-napcat",
			permissions: ["channel.manage", "channel.interact", "ui.panel"],
		});
		const thirdPartyChannel = makePluginRow({
			id: "community-chat",
			kind: "third-party",
			permissions: ["channel.interact"],
		});
		const thirdPartyTool = makePluginRow({
			id: "community-helper",
			kind: "third-party",
			modelProviders: ["custom-llm"],
			tools: ["helper.run"],
		});
		const imageGen = makePluginRow({ id: "image-generation", modelProviders: ["image"] });
		const mediaUnderstanding = makePluginRow({ id: "media-understanding" });
		const skills = makePluginRow({ id: "skills", tools: ["skills.read"] });
		const history = makePluginRow({ id: "history", permissions: [] });

		expect(pluginGroup(onebot)).toBe("channels");
		expect(pluginGroup(thirdPartyChannel)).toBe("channels");
		expect(pluginGroup(thirdPartyTool)).toBe("abilities");
		expect(pluginGroup(skills)).toBe("abilities");
		expect(pluginGroup(history)).toBe("abilities");
		expect(pluginGroup(imageGen)).toBe("media");
		expect(pluginGroup(mediaUnderstanding)).toBe("media");
	});

	test("uses P-PL-21 Lucide icons and allows pinning every plugin with a panel", () => {
		expect(pluginRailIcon("onebot-napcat")).toBe("message-circle");
		expect(pluginRailIcon("device-control")).toBe("monitor-smartphone");
		expect(pluginRailIcon("mcp")).toBe("server");
		expect(pluginRailIcon("acp")).toBe("square-terminal");
		expect(pluginRailIcon("skills")).toBe("book-open");
		expect(pluginRailIcon("proactive-scheduler")).toBe("bell-ring");
		expect(pluginRailIcon("history")).toBe("history");
		expect(pluginRailIcon("memory")).toBe("brain");
		expect(pluginRailIcon("image-generation")).toBe("image");
		expect(pluginRailIcon("video-generation")).toBe("film");
		expect(pluginRailIcon("speech-generation")).toBe("audio-lines");
		expect(pluginRailIcon("sticker-meme")).toBe("smile");
		expect(pluginRailIcon("media-understanding")).toBe("scan-eye");
		expect(pluginRailIcon("community-helper")).toBe("puzzle");

		expect(isPluginPinnable(makePluginRow({ id: "onebot-napcat" }))).toBe(true);
		expect(isPluginPinnable(makePluginRow({ id: "skills" }))).toBe(true);
		expect(isPluginPinnable(makePluginRow({ id: "device-control" }))).toBe(true);
		expect(isPluginPinnable(makePluginRow({ id: "history", permissions: [] }))).toBe(false);
		expect(pluginSurface(makePluginRow({ id: "device-control" }))).toBe("workbench");
	});

	test("keeps fixed P-PL-19 table order regardless of enabled or error state", () => {
		const now = new Date().toISOString();
		const mcpErr = makePluginRow({
			id: "mcp",
			name: "MCP",
			status: { code: "degraded", level: "error", updatedAt: now },
		});
		const acpOff = makePluginRow({
			enabled: 0,
			id: "acp",
			name: "ACP",
			status: { code: "status_unconfigured", level: "unknown", updatedAt: now },
		});
		const skillsOk = makePluginRow({
			id: "skills",
			name: "Skills",
			status: { code: "ready", level: "ok", updatedAt: now },
		});
		const tpB = makePluginRow({ id: "tp-b", kind: "third-party", name: "Beta" });
		const tpA = makePluginRow({ id: "tp-a", kind: "third-party", name: "Alpha" });

		const ordered = sortPluginsFixed([tpB, skillsOk, acpOff, tpA, mcpErr]);
		expect(ordered.map((item) => item.id)).toEqual(["mcp", "acp", "skills", "tp-a", "tp-b"]);
	});
});

describe("plugin status badges and attention count (P-PL-22)", () => {
	test("maps status codes to actionable badges and never returns unknown outcome", () => {
		const now = new Date().toISOString();

		const onebotUnconfigured = makePluginRow({
			id: "onebot-napcat",
			status: { code: "status_unconfigured", level: "unknown", updatedAt: now },
		});
		expect(pluginStatusPresentation(onebotUnconfigured)).toEqual({
			label: "plugins_badge_needs_setup",
			state: "wait",
		});
		expect(pluginNeedsAttention(onebotUnconfigured)).toBe(true);

		const onebotConnected = makePluginRow({
			id: "onebot-napcat",
			status: { code: "status_connected", level: "ok", updatedAt: now },
		});
		expect(pluginStatusPresentation(onebotConnected)).toEqual({
			label: "plugins_badge_connected",
			state: "on",
		});
		expect(pluginNeedsAttention(onebotConnected)).toBe(false);

		const skillsReady = makePluginRow({
			id: "skills",
			status: { code: "ready", level: "ok", updatedAt: now },
		});
		expect(pluginStatusPresentation(skillsReady)).toBeNull();

		const acpReady = makePluginRow({
			id: "acp",
			status: { code: "status_configured", level: "ok", updatedAt: now },
		});
		expect(pluginStatusPresentation(acpReady)).toEqual({
			label: "plugins_badge_ready",
			state: "on",
		});

		const mediaNoModel = makePluginRow({
			id: "media-understanding",
			status: { code: "status_no_models", level: "warning", updatedAt: now },
		});
		expect(pluginStatusPresentation(mediaNoModel)).toEqual({
			label: "plugins_badge_needs_model",
			state: "wait",
		});
		expect(pluginNeedsAttention(mediaNoModel)).toBe(true);

		const proactiveOff = makePluginRow({
			id: "proactive-scheduler",
			status: { code: "disabled", level: "warning", updatedAt: now },
		});
		expect(pluginStatusPresentation(proactiveOff)).toEqual({
			label: "plugins_badge_off",
			state: "off",
		});
		expect(pluginNeedsAttention(proactiveOff)).toBe(false);

		const imageNoModel = makePluginRow({
			id: "image-generation",
			status: { code: "status_no_models", level: "warning", updatedAt: now },
		});
		expect(pluginStatusPresentation(imageNoModel)).toEqual({
			label: "plugins_badge_needs_model",
			state: "wait",
		});

		const videoRunning = makePluginRow({
			id: "video-generation",
			status: { code: "status_ready", level: "ok", metrics: { active: 2 }, updatedAt: now },
		});
		expect(pluginStatusPresentation(videoRunning)?.state).toBe("run");

		const deviceIdle = makePluginRow({
			id: "device-control",
			status: { code: "status_listening", level: "ok", metrics: { nodes: 0 }, updatedAt: now },
		});
		expect(pluginStatusPresentation(deviceIdle)).toEqual({
			label: "plugins_badge_no_device_online",
			state: "off",
		});

		const deviceOnline = makePluginRow({
			id: "device-control",
			status: { code: "status_connected", level: "ok", metrics: { nodes: 3 }, updatedAt: now },
		});
		expect(pluginStatusPresentation(deviceOnline)?.state).toBe("on");

		const unknownStatus = makePluginRow({
			id: "third-party-x",
			kind: "third-party",
			status: { level: "unknown", updatedAt: now },
		});
		expect(pluginStatusPresentation(unknownStatus)).toBeNull();

		const stale = makePluginRow({
			id: "skills",
			status: {
				code: "ready",
				level: "ok",
				staleAfterMs: 1000,
				updatedAt: new Date(Date.now() - 5000).toISOString(),
			},
		});
		expect(pluginStatusPresentation(stale)).toEqual({
			label: "plugins_status_stale",
			state: "unknown",
		});
	});
});

describe("PluginAboutView formatting (P-PL-23)", () => {
	test("formats run mode, booleans, and empty values without raw wire names", () => {
		expect(pluginRunModeLabel("host")).toBe("plugins_run_mode_host");
		expect(pluginRunModeLabel("isolated")).toBe("plugins_run_mode_isolated");

		const row = makePluginRow({
			id: "onebot-napcat",
			runMode: "host",
			status: {
				code: "status_connected",
				details: { endpoint: "", mounted: true, paused: false },
				level: "ok",
				metrics: { events: 42 },
				summary: "Raw English summary",
				updatedAt: new Date().toISOString(),
			},
		});
		const html = renderToStaticMarkup(<PluginAboutView plugin={row} />);
		expect(html).toContain("plugins_run_mode_host");
		expect(html).toContain("plugins_value_unconfigured");
		expect(html).toContain("plugins_bool_on");
		expect(html).toContain("plugins_bool_off");
		expect(html).not.toContain("Raw English summary");
	});
});

describe("SaveBar sticky clipping (PL6) and compact header (PL12)", () => {
	test("SettingsGroup clips corners with overflow-clip instead of overflow-hidden", () => {
		const html = renderToStaticMarkup(
			<SettingsGroup title="Group">
				<div>Body</div>
			</SettingsGroup>,
		);
		expect(html).toContain("overflow-clip");
		expect(html).not.toContain("overflow-hidden");
	});

	test("PageHeader keeps extra inline when extraInline is set", () => {
		const html = renderToStaticMarkup(
			<PageHeader
				title="Plugin"
				extraInline
				extra={<span data-testid="header-switch">Switch</span>}
			/>,
		);
		expect(html).toContain("header-switch");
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

describe("PluginCapabilitiesSection and PanelBoundary (PL14)", () => {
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

	test("PanelBoundary derives error state from a crashing child", () => {
		expect(PanelBoundary.getDerivedStateFromError(new Error("boom"))).toEqual({ error: "boom" });
		const html = renderToStaticMarkup(
			<PanelBoundary pluginId="crash-plugin">
				<div>healthy child</div>
			</PanelBoundary>,
		);
		expect(html).toContain("healthy child");
	});
});

describe("PanelHost", () => {
	const multiPanelUi = definePluginUi({
		layout: "wide",
		panels: [
			{
				component: () => <div data-panel="first">First Panel Body</div>,
				icon: "server",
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
