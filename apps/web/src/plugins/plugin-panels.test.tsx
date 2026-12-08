import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import mcpUi from "../../../../plugins/mcp/src/ui.tsx";
import acpUi from "../../../../plugins/acp/src/ui.tsx";
import imageGenerationUi from "../../../../plugins/image-generation/src/ui.tsx";
import { oneBotNapCatManifest } from "../../../../plugins/onebot-napcat/src/manifest.ts";
import oneBotUi from "../../../../plugins/onebot-napcat/src/ui.tsx";
import openAiUi from "../../../../plugins/openai-compatible/src/ui.tsx";
import proactiveUi from "../../../../plugins/proactive-scheduler/src/ui.tsx";
import skillsUi from "../../../../plugins/skills/src/ui.tsx";
import stickerUi from "../../../../plugins/sticker-meme/src/ui.tsx";
import videoGenerationUi from "../../../../plugins/video-generation/src/ui.tsx";
import { i18n as acpI18n } from "../../../../plugins/acp/src/i18n.ts";
import { i18n as imageGenerationI18n } from "../../../../plugins/image-generation/src/i18n.ts";
import { i18n as mcpI18n } from "../../../../plugins/mcp/src/i18n.ts";
import { i18n as oneBotI18n } from "../../../../plugins/onebot-napcat/src/i18n.ts";
import { i18n as openAiI18n } from "../../../../plugins/openai-compatible/src/i18n.ts";
import { i18n as proactiveI18n } from "../../../../plugins/proactive-scheduler/src/i18n.ts";
import { i18n as skillsI18n } from "../../../../plugins/skills/src/i18n.ts";
import { i18n as stickerI18n } from "../../../../plugins/sticker-meme/src/i18n.ts";
import { i18n as videoGenerationI18n } from "../../../../plugins/video-generation/src/i18n.ts";
import type { PluginUiModuleDefinition } from "@tsukaima/sdk/ui";

const plugin: PluginSummary = {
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
	status: {
		code: "status_connected",
		details: { endpoint: "ws://napcat.test:3001" },
		level: "ok",
		metrics: { events: 1284, reconnects: 0 },
		summary: "Connected to NapCat",
		updatedAt: new Date().toISOString(),
	},
	version: "0.1.0",
};

function fakeI18n(): PluginI18n {
	return {
		formatDate: (value) => String(value),
		formatNumber: (value) => String(value),
		locale: "en",
		locales: ["en"],
		t: (key) => key,
	};
}

function renderPanel(
	definition: PluginUiModuleDefinition,
	i18n: PluginI18n = fakeI18n(),
	pluginValue: PluginSummary = plugin,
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
				status: plugin.status,
			}}
		>
			<Panel />
		</PluginPanelProvider>,
	);
}

describe("built-in plugin panels", () => {
	test("renders the onebot connection panel with localized copy", () => {
		const html = renderPanel(oneBotUi, oneBotI18n.bind("en"));
		expect(html).toContain("Channel status");
		expect(html).toContain("1284");
		const zh = renderPanel(oneBotUi, oneBotI18n.bind("zh-cn"));
		expect(zh).toContain("通道状态");
	});

	test("renders the onebot settings panel with translated field labels and hints", () => {
		const settingsPlugin: PluginSummary = {
			...plugin,
			config: { mode: "forward", wsUrl: "ws://napcat.test:3001" },
			configSchema: oneBotNapCatManifest.configSchema,
			secretKeys: oneBotNapCatManifest.secretKeys,
		};
		const en = renderPanel(oneBotUi, oneBotI18n.bind("en"), settingsPlugin, "settings");
		expect(en).toContain("WebSocket URL");
		expect(en).toContain("NapCat forward WebSocket address");
		expect(en).toContain("Reply with a quote");
		expect(en).toContain("Reconnect backoff");
		expect(en).toContain("Connection");
		// The raw schema key is never used as a visible label.
		expect(en).not.toContain(">wsUrl<");
		const zh = renderPanel(oneBotUi, oneBotI18n.bind("zh-cn"), settingsPlugin, "settings");
		expect(zh).toContain("WebSocket 地址");
		expect(zh).toContain("以引用方式回复");
		expect(zh).toContain("重连退避");
		expect(zh).toContain("连接");
		expect(zh).not.toContain(">wsUrl<");
	});

	test("renders the openai-compatible provider panel with a model catalog", () => {
		const html = renderPanel(openAiUi, openAiI18n.bind("en"), {
			...plugin,
			config: {
				baseUrl: "https://models.example/v1",
				models: [
					{
						enabled: true,
						free: true,
						id: "fast-chat",
						modelType: "classifier",
						name: "Fast Chat",
						supportsTools: true,
						vendor: "vendor-a",
					},
					{ enabled: false, id: "slow-chat" },
				],
			},
			id: "openai-compatible",
			name: "openai-compatible",
			secretKeys: ["apiKey"],
		});
		expect(html).toContain("Models");
		expect(html).toContain("Discover models");
		expect(html).toContain("fast-chat");
		expect(html).toContain("Fast Chat");
		expect(html).toContain("slow-chat");
		// Compact rows carry badges and capability chips; the editors stay behind `Details`.
		expect(html).toContain("128k");
		expect(html).toContain("free");
		expect(html).toContain("classifier");
		expect(html).toContain("tools");
		expect(html).toContain("decision");
		expect(html).toContain("Default");
		expect(html).toContain("Details");
		expect(html).toContain("Remove model");
		expect(html).not.toContain("Temperature");
		expect(html).not.toContain("Stop sequences");
		// Grouping, filtering, and batch actions are part of the list, not a separate screen.
		expect(html).toContain("Select all filtered");
		expect(html).toContain("Deselect all filtered");
		expect(html).toContain("Expand all");
		expect(html).toContain("Enabled only");
		expect(html).toContain("By vendor");
		expect(html).toContain("By type");
		expect(html).not.toContain("Edit this value in the plugin configuration JSON.");
		expect(html.indexOf("onebot-napcat")).toBe(-1);
	});

	test("localizes the compact openai-compatible model list in zh-cn", () => {
		const html = renderPanel(openAiUi, openAiI18n.bind("zh-cn"), {
			...plugin,
			config: {
				baseUrl: "https://models.example/v1",
				models: [{ enabled: true, id: "fast-chat", name: "Fast Chat" }],
			},
			id: "openai-compatible",
			name: "openai-compatible",
			secretKeys: ["apiKey"],
		});
		expect(html).toContain("模型目录");
		expect(html).toContain("详情");
		expect(html).toContain("全选筛选结果");
		expect(html).toContain("取消全选筛选结果");
		expect(html).toContain("仅启用");
		expect(html).toContain("按厂商");
	});

	test("renders the proactive-scheduler panel in en and zh-cn", () => {
		const proactivePlugin: PluginSummary = {
			...plugin,
			id: "proactive-scheduler",
			name: "proactive-scheduler",
			permissions: ["ui.panel", "tools", "tasks.create", "conversation.read", "channel.send"],
		};
		const html = renderPanel(proactiveUi, proactiveI18n.bind("en"), proactivePlugin);
		expect(html).toContain("Proactive scheduler");
		expect(html).toContain("Scheduled tasks");
		expect(html).toContain("Dry-run simulation");
		const zh = renderPanel(proactiveUi, proactiveI18n.bind("zh-cn"), proactivePlugin);
		expect(zh).toContain("主动消息调度");
		expect(zh).toContain("已排期任务");
		expect(zh).toContain("试运行");
	});

	test("renders the MCP server panel in en and zh-cn", () => {
		const mcpPlugin: PluginSummary = {
			...plugin,
			id: "mcp",
			name: "mcp",
			permissions: ["ui.panel", "tools", "audit.write", "storage.global"],
		};
		const html = renderPanel(mcpUi, mcpI18n.bind("en"), mcpPlugin);
		expect(html).toContain("MCP servers");
		expect(html).toContain("Add MCP server");
		expect(html).toContain("Access scope");
		expect(html).toContain("Loading MCP servers…");
		const zh = renderPanel(mcpUi, mcpI18n.bind("zh-cn"), mcpPlugin);
		expect(zh).toContain("MCP 服务器");
		expect(zh).toContain("添加 MCP 服务器");
		expect(zh).toContain("使用权限");
		expect(zh).toContain("正在加载 MCP 服务器…");
		expect(mcpI18n.bind("en").t("auth_oauth_authorization_code")).toContain("OAuth");
		expect(mcpI18n.bind("zh-cn").t("auth_oauth_authorization_code")).toContain("OAuth");
	});

	test("renders the Skills panel in en and zh-cn", () => {
		const skillsPluginSummary: PluginSummary = {
			...plugin,
			id: "skills",
			name: "skills",
			permissions: ["ui.panel", "tools", "audit.write"],
		};
		const html = renderPanel(skillsUi, skillsI18n.bind("en"), skillsPluginSummary);
		expect(html).toContain("Skills");
		expect(html).toContain("Rescan");
		const zh = renderPanel(skillsUi, skillsI18n.bind("zh-cn"), skillsPluginSummary);
		expect(zh).toContain("技能");
		expect(zh).toContain("重新扫描");
	});

	test("renders the sticker-meme library panel in en and zh-cn", () => {
		const stickerPlugin: PluginSummary = {
			...plugin,
			id: "sticker-meme",
			name: "sticker-meme",
			permissions: ["ui.panel", "media.read", "media.write"],
			secretKeys: ["telegramBotToken"],
		};
		const html = renderPanel(stickerUi, stickerI18n.bind("en"), stickerPlugin);
		expect(html).toContain("Sticker library");
		expect(html).toContain("Add sticker from URL");
		expect(html).toContain("Steal from QQ chat");
		expect(html).toContain("Uncategorized stickers");
		expect(html).toContain("No sticker packs yet");
		expect(html).toContain("Telegram bot token");
		expect(html).toContain("Bot token");
		expect(html).toContain("Animated format");
		expect(html).toContain("Video format");
		expect(html).toContain("Classification model");
		expect(html).toContain("Auto (configured vision model)");
		expect(html).toContain("Save model settings");
		expect(html).toContain("Import workers");
		expect(html).toContain("Semantic workers");
		expect(html).toContain("Classify in a separate background job");
		expect(html).toContain("Turn prompt injection");
		expect(html).toContain("Inject sticker decision prompt");
		expect(html).toContain("Save prompt settings");
		expect(html).toContain("Expand a pack to browse its stickers");
		expect(html).not.toContain("No items in this view.");
		const zh = renderPanel(stickerUi, stickerI18n.bind("zh-cn"), stickerPlugin);
		expect(zh).toContain("表情包素材库");
		expect(zh).toContain("从 URL 添加表情包");
		expect(zh).toContain("从 QQ 聊天偷表情包");
		expect(zh).toContain("无分类的表情包");
		expect(zh).toContain("还没有表情包");
		expect(zh).toContain("Telegram 机器人 Token");
		expect(zh).toContain("动态表情格式");
		expect(zh).toContain("视频表情格式");
		expect(zh).toContain("分类模型");
		expect(zh).toContain("自动（使用已配置的视觉模型）");
		expect(zh).toContain("保存模型设置");
		expect(zh).toContain("导入并发数");
		expect(zh).toContain("语义并发数");
		expect(zh).toContain("在独立后台任务中分类");
		expect(zh).toContain("回合提示词注入");
		expect(zh).toContain("启用表情包决策提示词注入");
		expect(zh).toContain("保存提示词设置");
		expect(zh).toContain("展开表情包即可浏览素材");
	});

	test("renders the ACP CLI providers panel in en and zh-cn", () => {
		const acpPluginSummary: PluginSummary = {
			...plugin,
			id: "acp",
			name: "acp",
			permissions: [
				"ui.panel",
				"models.provide",
				"tools",
				"audit.write",
				"net.outbound",
				"fs.scoped",
				"proc.spawn",
			],
		};
		const html = renderPanel(acpUi, acpI18n.bind("en"), acpPluginSummary);
		expect(html).toContain("CLI &amp; ACP runtime manager");
		expect(html).toContain("ACP profiles");
		expect(html).toContain("+ Antigravity");
		expect(html).toContain("+ Codex");
		expect(html).toContain("+ Claude Code");
		expect(html).toContain("Custom packages");
		const zh = renderPanel(acpUi, acpI18n.bind("zh-cn"), acpPluginSummary);
		expect(zh).toContain("CLI 与 ACP 运行时管理");
		expect(zh).toContain("ACP 配置");
		expect(zh).toContain("+ 自定义");
		expect(zh).toContain("自定义包");
	});

	test("renders the image-generation panel in en and zh-cn", () => {
		const imagePlugin: PluginSummary = {
			...plugin,
			config: { maxCount: 4, mode: "auto" },
			id: "image-generation",
			name: "image-generation",
			permissions: ["ui.panel", "tools", "media.read", "media.write", "channel.send"],
		};
		const html = renderPanel(imageGenerationUi, imageGenerationI18n.bind("en"), imagePlugin);
		expect(html).toContain("Provider mode");
		expect(html).toContain("Auto (routing policies)");
		expect(html).toContain("API providers");
		expect(html).toContain("ACP providers");
		expect(html).toContain("Tool description");
		expect(html).toContain("Prompt constraints");
		expect(html).toContain("Default aspect ratio");
		expect(html).toContain("Maximum images per call");
		expect(html).toContain("Available models");
		const zh = renderPanel(imageGenerationUi, imageGenerationI18n.bind("zh-cn"), imagePlugin);
		expect(zh).toContain("提供方模式");
		expect(zh).toContain("自动（路由策略）");
		expect(zh).toContain("工具描述");
		expect(zh).toContain("提示词约束");
		expect(zh).toContain("默认宽高比");
		expect(zh).toContain("可用模型");
	});

	test("renders the video-generation panel in en and zh-cn", () => {
		const videoPlugin: PluginSummary = {
			...plugin,
			config: { maxWaitMs: 600000, mode: "auto", pollAfterMs: 3000 },
			id: "video-generation",
			name: "video-generation",
			permissions: ["ui.panel", "tools", "media.read", "media.write", "tasks.create"],
		};
		const html = renderPanel(videoGenerationUi, videoGenerationI18n.bind("en"), videoPlugin);
		expect(html).toContain("Provider mode");
		expect(html).toContain("Generate tool description");
		expect(html).toContain("Status tool description");
		expect(html).toContain("Prompt constraints");
		expect(html).toContain("Poll interval (ms)");
		expect(html).toContain("Maximum wait (ms)");
		expect(html).toContain("Recent tasks");
		const zh = renderPanel(videoGenerationUi, videoGenerationI18n.bind("zh-cn"), videoPlugin);
		expect(zh).toContain("提供方模式");
		expect(zh).toContain("生成工具描述");
		expect(zh).toContain("状态工具描述");
		expect(zh).toContain("提示词约束");
		expect(zh).toContain("轮询间隔（毫秒）");
		expect(zh).toContain("最近任务");
	});

	test("renders the ACP model catalog as a compact, filterable list", () => {
		const acpPluginSummary: PluginSummary = {
			...plugin,
			config: {
				profiles: [
					{
						command: "codex-acp",
						id: "codex",
						models: [
							{
								enabled: true,
								id: "gpt-5.4",
								name: "Codex",
								supportsReasoning: true,
								supportsTools: true,
							},
							{ enabled: false, id: "gpt-5.4-mini" },
						],
					},
				],
			},
			id: "acp",
			name: "acp",
			permissions: ["ui.panel", "models.provide", "tools", "audit.write"],
		};
		const html = renderPanel(acpUi, acpI18n.bind("en"), acpPluginSummary);
		expect(html).toContain("gpt-5.4");
		expect(html).toContain("Codex");
		expect(html).toContain("128k");
		expect(html).toContain("reasoning");
		expect(html).toContain("Details");
		expect(html).toContain("Select all filtered");
		expect(html).toContain("Deselect all filtered");
		expect(html).toContain("Enabled only");
		const zh = renderPanel(acpUi, acpI18n.bind("zh-cn"), acpPluginSummary);
		expect(zh).toContain("详情");
		expect(zh).toContain("全选筛选结果");
	});
});
