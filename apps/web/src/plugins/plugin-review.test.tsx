import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import {
	PluginPanelProvider,
	type PluginSummary,
	type PluginUiModuleDefinition,
} from "@tsukaima/sdk/ui";
import imageGenerationUi from "../../../../plugins/image-generation/src/ui.tsx";
import { i18n as imageGenerationI18n } from "../../../../plugins/image-generation/src/i18n.ts";
import { i18n as mcpI18n } from "../../../../plugins/mcp/src/i18n.ts";
import { McpServerDetailView } from "../../../../plugins/mcp/src/ui-server-detail.tsx";
import { i18n as oneBotI18n } from "../../../../plugins/onebot-napcat/src/i18n.ts";
import oneBotUi from "../../../../plugins/onebot-napcat/src/ui.tsx";
import { i18n as speechGenerationI18n } from "../../../../plugins/speech-generation/src/i18n.ts";
import speechGenerationUi from "../../../../plugins/speech-generation/src/ui.tsx";
import { i18n as videoGenerationI18n } from "../../../../plugins/video-generation/src/i18n.ts";
import videoGenerationUi from "../../../../plugins/video-generation/src/ui.tsx";

const basePlugin: PluginSummary = {
	apiVersion: "1",
	config: {},
	configSchema: undefined,
	enabled: 1,
	id: "onebot-napcat",
	kind: "builtin",
	name: "onebot-napcat",
	permissions: ["ui.panel"],
	runMode: "host",
	secretKeys: [],
	secretsSet: [],
	status: null,
	version: "0.1.0",
};

function renderPanel(
	definition: PluginUiModuleDefinition,
	i18n: PluginI18n,
	pluginValue: PluginSummary,
	panelId?: string,
): string {
	const panel =
		panelId === undefined
			? definition.panels[0]
			: definition.panels.find((candidate) => candidate.id === panelId);
	if (panel === undefined) throw new Error("no panel");
	const Panel = panel.component;
	return renderToStaticMarkup(
		<PluginPanelProvider
			value={{
				config: {
					save: async () => {},
					saving: false,
					secretsSet: pluginValue.secretsSet,
					value: pluginValue.config,
				},
				i18n,
				notify: { error: () => {}, info: () => {}, success: () => {} },
				plugin: pluginValue,
				refresh: async () => {},
				rpc: { call: async <T,>() => ({ ok: true }) as T },
				status: pluginValue.status,
			}}
		>
			<Panel />
		</PluginPanelProvider>,
	);
}

describe("plugin review regressions (PL5, PL8, PL13)", () => {
	test("OneBot shows EmptyState with Configure button and hides reconnect/figures when unconfigured (PL8)", () => {
		const unconfigured: PluginSummary = {
			...basePlugin,
			status: {
				code: "status_unconfigured",
				details: {},
				level: "unknown",
				metrics: { events: 0, reconnects: 0 },
				updatedAt: new Date().toISOString(),
			},
		};
		const zh = renderPanel(oneBotUi, oneBotI18n.bind("zh-cn"), unconfigured);
		expect(zh).toContain("尚未配置 WebSocket 地址");
		expect(zh).toContain("去配置");
		expect(zh).not.toContain("立即重连");
		expect(zh).not.toContain(">host<");
	});

	test("MCP server detail renders self-framed header, sign-in banner, open tools, and stored-only access controls (PL5)", () => {
		const mcpPlugin: PluginSummary = {
			...basePlugin,
			id: "mcp",
			name: "mcp",
			permissions: ["ui.panel", "tools", "audit.write", "storage.global"],
		};
		const html = renderToStaticMarkup(
			<PluginPanelProvider
				value={{
					config: { save: async () => {}, saving: false, secretsSet: [], value: {} },
					i18n: mcpI18n.bind("zh-cn"),
					notify: { error: () => {}, info: () => {}, success: () => {} },
					plugin: mcpPlugin,
					refresh: async () => {},
					rpc: { call: async <T,>() => ({ ok: true }) as T },
					status: null,
				}}
			>
				<McpServerDetailView
					busy={false}
					server={{
						allowedTools: [],
						configured: true,
						defaultSideEffect: "mutating",
						deferred: true,
						disabledTools: ["delete_note"],
						enabled: true,
						id: "docs-search",
						maxTaskDurationMs: 60000,
						name: "资料检索",
						oauth: {
							grantType: "authorization_code",
							hasRefreshToken: false,
							status: "unauthenticated",
						},
						scope: "admin",
						secretKeys: [],
						state: "auth_required",
						surface: "both",
						taskMode: "sync_only",
						timeoutMs: 30000,
						tools: [
							{ description: "Search docs", inputSchema: {}, name: "search_documents" },
							{ description: "Delete note", inputSchema: {}, name: "delete_note" },
						],
						transport: { type: "http", url: "https://search.example.invalid/mcp" },
					}}
					onAuthorize={() => {}}
					onClearOAuth={() => {}}
					onCompleteOAuth={async () => true}
					onDelete={() => {}}
					onEdit={() => {}}
					onOpenAllTools={() => {}}
					onReconnect={() => {}}
					onToggle={() => {}}
					onToggleTool={() => {}}
					onUpdateAccess={() => {}}
				/>
			</PluginPanelProvider>,
		);
		expect(html).toContain("资料检索");
		expect(html).toContain("需要重新登录");
		expect(html).toContain("去登录");
		expect(html).toContain("2 个里开放了 1 个");
		expect(html).toContain("全部开放");
		expect(html).toContain("search_documents");
		expect(html).toContain("delete_note");
		expect(html).toContain("谁能用");
		expect(html).toContain("对话");
		expect(html).toContain("工作区");
		expect(html).toContain("仅管理员");
		expect(html).not.toContain("先问我");
		expect(html).not.toContain("概览");
	});

	test("image, video, and speech panels use clarified localized labels (PL13)", () => {
		expect(imageGenerationUi.panels[0]?.rendersConfig).toBe(true);
		expect(videoGenerationUi.panels[0]?.rendersConfig).toBe(true);
		const imageZh = renderPanel(
			imageGenerationUi,
			imageGenerationI18n.bind("zh-cn"),
			{ ...basePlugin, id: "image-generation", name: "image-generation" },
		);
		expect(imageZh).toContain("开启画图工具");
		const videoZh = renderPanel(
			videoGenerationUi,
			videoGenerationI18n.bind("zh-cn"),
			{ ...basePlugin, id: "video-generation", name: "video-generation" },
		);
		expect(videoZh).toContain("开启视频生成工具");
		const speechZh = renderPanel(
			speechGenerationUi,
			speechGenerationI18n.bind("zh-cn"),
			{ ...basePlugin, id: "speech-generation", name: "speech-generation" },
			"overview",
		);
		expect(speechZh).not.toContain(">off<");
		expect(speechZh).not.toContain("id=host-models");
	});
});
