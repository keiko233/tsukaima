import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import mcpUi from "../../../../plugins/mcp/src/ui.tsx";
import acpUi from "../../../../plugins/acp/src/ui.tsx";
import imageGenerationUi from "../../../../plugins/image-generation/src/ui.tsx";
import { oneBotNapCatManifest } from "../../../../plugins/onebot-napcat/src/manifest.ts";
import oneBotUi from "../../../../plugins/onebot-napcat/src/ui.tsx";
import proactiveUi from "../../../../plugins/proactive-scheduler/src/ui.tsx";
import skillsUi from "../../../../plugins/skills/src/ui.tsx";
import stickerUi from "../../../../plugins/sticker-meme/src/ui.tsx";
import videoGenerationUi from "../../../../plugins/video-generation/src/ui.tsx";
import deviceControlUi from "../../../../plugins/device-control/src/ui.tsx";
import { DeviceTakeoverModal } from "../../../../plugins/device-control/src/ui-takeover-modal.tsx";
import {
	buildDeviceFrameHttpUrl,
	computeThumbnailRetryDelayMs,
	DeviceTargetCard,
} from "../../../../plugins/device-control/src/ui-target-card.tsx";
import { useTakeoverConsoleSession } from "../../../../plugins/device-control/src/ui-takeover-session.tsx";
import { updatePluginRowsWithStatus } from "../lib/plugin-status-cache.ts";
import type { PluginRow } from "@tsukaima/contracts";
import {
	DEVICE_ADB_STATUS_RPC,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_PREVIEW_TAKEOVER_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_SSH_STATUS_RPC,
	deviceControlManifest,
} from "../../../../plugins/device-control/src/manifest.ts";
import speechGenerationUi from "../../../../plugins/speech-generation/src/ui.tsx";
import { speechGenerationManifest } from "../../../../plugins/speech-generation/src/manifest.ts";
import { i18n as acpI18n } from "../../../../plugins/acp/src/i18n.ts";
import { i18n as imageGenerationI18n } from "../../../../plugins/image-generation/src/i18n.ts";
import { i18n as mcpI18n } from "../../../../plugins/mcp/src/i18n.ts";
import { i18n as oneBotI18n } from "../../../../plugins/onebot-napcat/src/i18n.ts";
import { i18n as proactiveI18n } from "../../../../plugins/proactive-scheduler/src/i18n.ts";
import { i18n as skillsI18n } from "../../../../plugins/skills/src/i18n.ts";
import { i18n as stickerI18n } from "../../../../plugins/sticker-meme/src/i18n.ts";
import { i18n as videoGenerationI18n } from "../../../../plugins/video-generation/src/i18n.ts";
import { i18n as deviceControlI18n } from "../../../../plugins/device-control/src/i18n.ts";
import { i18n as speechGenerationI18n } from "../../../../plugins/speech-generation/src/i18n.ts";
import type { PluginUiModuleDefinition } from "@tsukaima/sdk/ui";

function TakeoverProbe({ targetId }: { readonly targetId: string }) {
	useTakeoverConsoleSession({
		fps: 5,
		interactive: true,
		somOverlay: false,
		targetId,
	});
	return null;
}

function FakeHtmlIFrameElement() {}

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

	test("renders the device-control overview and settings panels in en and zh-cn", () => {
		const devicePlugin: PluginSummary = {
			...plugin,
			config: { enabled: true },
			configSchema: deviceControlManifest.configSchema,
			id: "device-control",
			name: "device-control",
			permissions: deviceControlManifest.permissions,
			secretKeys: deviceControlManifest.secretKeys,
		};
		const en = renderPanel(deviceControlUi, deviceControlI18n.bind("en"), devicePlugin, "overview");
		expect(en).toContain("Devices &amp; Autopilot");
		expect(en).toContain("Emergency stop all");
		expect(en).toContain("Built-in Host ADB &amp; Wireless Pairing");
		expect(en).toContain("Built-in Linux SSH &amp; Waydroid Bridge");
		expect(en).toContain("No device nodes connected");
		const zh = renderPanel(
			deviceControlUi,
			deviceControlI18n.bind("zh-cn"),
			devicePlugin,
			"overview",
		);
		expect(zh).toContain("设备与自动驾驶");
		expect(zh).toContain("全局紧急急停");
		expect(zh).toContain("后端内置 Linux SSH 与 Waydroid 直连");
		expect(zh).toContain("暂无已连接的设备节点");
		const zhSettings = renderPanel(
			deviceControlUi,
			deviceControlI18n.bind("zh-cn"),
			devicePlugin,
			"settings",
		);
		expect(zh).toContain("后端内置 Host ADB 直连与无线配对");
		expect(zh).toContain("Better Auth 边缘节点令牌");
		expect(zhSettings).toContain("群聊操控与自动驾驶仅限管理员");
		expect(zhSettings).toContain("敏感应用拦截黑名单");
	});

	test("renders device-control live screen thumbnail cards and interactive takeover console in en and zh-cn", () => {
		const devicePlugin: PluginSummary = {
			...plugin,
			config: { enabled: true },
			configSchema: deviceControlManifest.configSchema,
			id: "device-control",
			name: "device-control",
			permissions: deviceControlManifest.permissions,
			secretKeys: deviceControlManifest.secretKeys,
		};
		const waydroidTarget: DeviceTargetDescriptor = {
			activeApp: { packageName: "com.hypergryph.arknights", title: "Waydroid - Arknights" },
			capabilities: ["frame.capture", "ui.tree", "touch", "keyboard", "system"],
			humanYieldUntilMs: Date.now() + 15_000,
			label: "Waydroid @ Homelab",
			platform: "android",
			resolution: { height: 720, width: 1280 },
			targetId: "android:homelab:192.168.240.112:5555",
		};
		const headlessLinuxTarget: DeviceTargetDescriptor = {
			capabilities: ["shell", "system"],
			label: "Linux SSH @ Homelab",
			platform: "linux",
			resolution: { height: 1080, width: 1920 },
			targetId: "linux:homelab",
		};

		expect(
			buildDeviceFrameHttpUrl({
				maxWidth: 640,
				som: false,
				targetId: waydroidTarget.targetId,
				tick: 3,
			}),
		).toContain("/api/plugins/device-control/frame?");

		const renderWithProvider = (locale: "en" | "zh-cn") =>
			renderToStaticMarkup(
				<PluginPanelProvider
					value={{
						config: {
							save: async () => {},
							saving: false,
							secretsSet: [],
							value: { enabled: true },
						},
						i18n: deviceControlI18n.bind(locale),
						notify: { error: () => {}, info: () => {}, success: () => {} },
						plugin: devicePlugin,
						refresh: async () => {},
						rpc: { call: async <T,>() => ({ ok: true }) as T },
						status: plugin.status,
					}}
				>
					<div>
						<DeviceTargetCard target={waydroidTarget} onOpenConsole={() => {}} />
						<DeviceTargetCard target={headlessLinuxTarget} onOpenConsole={() => {}} />
						<DeviceTakeoverModal target={waydroidTarget} onClose={() => {}} />
					</div>
				</PluginPanelProvider>,
			);

		const enHtml = renderWithProvider("en");
		expect(enHtml).toContain("/api/plugins/device-control/frame?");
		expect(enHtml).toContain("Live Takeover");
		expect(enHtml).toContain("Human takeover active");
		expect(enHtml).toContain("Headless shell session");
		expect(enHtml).toContain("Interactive Takeover (pause AI)");
		expect(enHtml).toContain("Vector SoM &amp; a11y #ref inspector");

		const zhHtml = renderWithProvider("zh-cn");
		expect(zhHtml).toContain("实时接管");
		expect(zhHtml).toContain("人类接管中");
		expect(zhHtml).toContain("当前为无头 Shell 会话");
		expect(zhHtml).toContain("交互接管（暂停 AI 操控）");
		expect(zhHtml).toContain("矢量 SoM 网格与无障碍 #ref 检查器");
	});

	test("renders the speech-generation overview and settings panels in en and zh-cn", () => {
		const speechPlugin: PluginSummary = {
			...plugin,
			config: { enabled: true },
			configSchema: speechGenerationManifest.configSchema,
			id: "speech-generation",
			name: "speech-generation",
			permissions: speechGenerationManifest.permissions,
			secretKeys: speechGenerationManifest.secretKeys,
		};
		const en = renderPanel(
			speechGenerationUi,
			speechGenerationI18n.bind("en"),
			speechPlugin,
			"overview",
		);
		expect(en).toContain("Voice Profiles &amp; Preview");
		expect(en).toContain("Persona Voice Profiles");
		expect(en).toContain("Synthesize preview");
		const zh = renderPanel(
			speechGenerationUi,
			speechGenerationI18n.bind("zh-cn"),
			speechPlugin,
			"overview",
		);
		expect(zh).toContain("音色档案与试听");
		expect(zh).toContain("Persona 角色音色档案");
		expect(zh).toContain("合成试听");
		const zhSettings = renderPanel(
			speechGenerationUi,
			speechGenerationI18n.bind("zh-cn"),
			speechPlugin,
			"settings",
		);
		expect(zhSettings).toContain("自动语音回复模式");
		expect(zhSettings).toContain("添加 IndexTTS-2 模板");
		expect(zhSettings).toContain("添加 GPT-SoVITS 模板");
	});

	test("deduplicates semantically identical plugin.status rows in updatePluginRowsWithStatus and backs off thumbnail errors", () => {
		const rowA: PluginRow = {
			...plugin,
			id: "device-control",
			modelProviders: [],
			name: "device-control",
			rpcMethods: [],
			status: {
				code: "status_connected",
				level: "ok",
				metrics: { nodes: 1, targets: 2 },
				summary: "1 node(s), 2 target(s) online",
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
			tools: [],
			ui: [],
		};
		const rowB: PluginRow = { ...rowA, id: "mcp", name: "mcp", status: null };
		const rows = [rowA, rowB];

		// Same semantic status with newer updatedAt -> null (no setQueryData re-render loop)
		expect(
			updatePluginRowsWithStatus(rows, "device-control", {
				code: "status_connected",
				level: "ok",
				metrics: { nodes: 1, targets: 2 },
				summary: "1 node(s), 2 target(s) online",
				updatedAt: "2026-01-01T00:00:05.000Z",
			}),
		).toBeNull();
		expect(updatePluginRowsWithStatus(rows, "mcp", null)).toBeNull();

		// Real change -> updates target row while preserving sibling row reference
		const updated = updatePluginRowsWithStatus(rows, "device-control", {
			code: "status_connected",
			level: "ok",
			metrics: { nodes: 1, targets: 3 },
			summary: "1 node(s), 3 target(s) online",
			updatedAt: "2026-01-01T00:00:10.000Z",
		});
		expect(updated).not.toBeNull();
		expect(updated?.[0]?.status?.metrics?.targets).toBe(3);
		expect(updated?.[1]).toBe(rowB);

		// Thumbnail retry backoff caps after 3 consecutive errors instead of infinite 1.8s polling
		expect(computeThumbnailRetryDelayMs(0)).toBe(1_800);
		expect(computeThumbnailRetryDelayMs(1)).toBe(3_600);
		expect(computeThumbnailRetryDelayMs(2)).toBe(7_200);
		expect(computeThumbnailRetryDelayMs(3)).toBe(14_400);
		expect(computeThumbnailRetryDelayMs(4)).toBeNull();
	});

	test("keeps device-control RPC effects and takeover WebSocket stable across repeated parent status re-renders", async () => {
		const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
		const prevWin = (globalThis as Record<string, unknown>).window;
		const prevDoc = (globalThis as Record<string, unknown>).document;
		const prevWs = (globalThis as Record<string, unknown>).WebSocket;
		const prevHtmlEl = (globalThis as Record<string, unknown>).HTMLElement;

		class FakeWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			static instances: FakeWebSocket[] = [];

			binaryType = "blob";
			closeCallsWhileConnecting = 0;
			closed = false;
			listeners = new Map<string, Set<(ev: unknown) => void>>();
			readyState = FakeWebSocket.CONNECTING;
			sent: string[] = [];
			readonly url: string;

			constructor(url: string) {
				this.url = url;
				FakeWebSocket.instances.push(this);
			}
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const set = this.listeners.get(type) ?? new Set();
				set.add(fn);
				this.listeners.set(type, set);
			}
			removeEventListener(type: string, fn: (ev: unknown) => void) {
				this.listeners.get(type)?.delete(fn);
			}
			send(payload: string) {
				this.sent.push(payload);
			}
			close() {
				if (this.readyState === FakeWebSocket.CONNECTING) {
					this.closeCallsWhileConnecting += 1;
				}
				this.closed = true;
				this.readyState = FakeWebSocket.CLOSED;
			}
			triggerOpen() {
				this.readyState = FakeWebSocket.OPEN;
				for (const fn of this.listeners.get("open") ?? []) fn({});
			}
		}

		interface FakeNode {
			addEventListener(): void;
			appendChild(child: FakeNode): FakeNode;
			children: FakeNode[];
			getBoundingClientRect(): { bottom: number; height: number; left: number; right: number; top: number; width: number; x: number; y: number };
			scrollLeft: number;
			scrollTop: number;
			insertBefore(child: FakeNode): FakeNode;
			namespaceURI?: string;
			nodeType: number;
			nodeValue?: string;
			ownerDocument: unknown;
			removeAttribute(): void;
			removeChild(child: FakeNode): FakeNode;
			removeEventListener(): void;
			setAttribute(): void;
			style: Record<string, unknown>;
			tagName?: string;
		}

		const doc: {
			activeElement: null;
			addEventListener(): void;
			body?: FakeNode;
			createElement(tag: string): FakeNode;
			createElementNS(_ns: string, tag: string): FakeNode;
			createTextNode(text: string): FakeNode;
			defaultView?: unknown;
			documentElement?: FakeNode;
			nodeType: number;
			removeEventListener(): void;
			visibilityState: string;
		} = {
			activeElement: null,
			addEventListener() {},
			createElement(tag: string): FakeNode {
				return {
					addEventListener() {},
					appendChild(c) {
						this.children.push(c);
						return c;
					},
					children: [],
					getBoundingClientRect: () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0 }),
					scrollLeft: 0,
					scrollTop: 0,
					insertBefore(c) {
						this.children.push(c);
						return c;
					},
					namespaceURI: "http://www.w3.org/1999/xhtml",
					nodeType: 1,
					ownerDocument: doc,
					removeAttribute() {},
					removeChild(c) {
						return c;
					},
					removeEventListener() {},
					setAttribute() {},
					style: {},
					tagName: tag.toUpperCase(),
				};
			},
			createElementNS(_ns: string, tag: string) {
				return doc.createElement(tag);
			},
			createTextNode(text: string): FakeNode {
				return {
					addEventListener() {},
					appendChild(c) {
						return c;
					},
					children: [],
					getBoundingClientRect: () => ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0 }),
					scrollLeft: 0,
					scrollTop: 0,
					insertBefore(c) {
						return c;
					},
					nodeType: 3,
					nodeValue: text,
					ownerDocument: doc,
					removeAttribute() {},
					removeChild(c) {
						return c;
					},
					removeEventListener() {},
					setAttribute() {},
					style: {},
				};
			},
			nodeType: 9,
			removeEventListener() {},
			visibilityState: "visible",
		};
		doc.body = doc.createElement("body");
		doc.documentElement = doc.body;
		const win = {
			addEventListener() {},
			document: doc,
			removeEventListener() {},
			event: undefined,
			HTMLIFrameElement: FakeHtmlIFrameElement,
			location: { host: "127.0.0.1:7420", protocol: "http:" },
		};
		doc.defaultView = win;

		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
		(globalThis as Record<string, unknown>).window = win;
		(globalThis as Record<string, unknown>).document = doc;
		(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
		(globalThis as Record<string, unknown>).HTMLElement = FakeHtmlIFrameElement;

		try {
			const rpcCounts = new Map<string, number>();
			const OverviewPanel = deviceControlUi.panels[0]!.component;

			const container = doc.createElement("div");
			const root = createRoot(container as unknown as Element);

			const renderHostTurn = async (turn: number, targetId: string, withTakeover: boolean) => {
				const dcPlugin: PluginSummary = {
					...plugin,
					id: "device-control",
					name: "device-control",
					permissions: deviceControlManifest.permissions,
					status: {
						code: "status_connected",
						level: "ok",
						metrics: { nodes: 1, targets: turn },
						summary: `turn ${turn}`,
						updatedAt: new Date(1_700_000_000_000 + turn * 1_000).toISOString(),
					},
				};
				// Deliberately pass brand-new inline rpc/notify/i18n/config objects on every render
				await act(async () => {
					root.render(
						<PluginPanelProvider
							value={{
								config: {
									save: async () => {},
									saving: false,
									secretsSet: [],
									value: {},
								},
								i18n: deviceControlI18n.bind("en"),
								notify: { error: () => {}, info: () => {}, success: () => {} },
								plugin: dcPlugin,
								refresh: async () => {},
								rpc: {
									call: async <T,>(method: string): Promise<T> => {
										rpcCounts.set(method, (rpcCounts.get(method) ?? 0) + 1);
										if (method === DEVICE_SNAPSHOT_RPC) {
											return { events: [], listenEndpoint: null, nodes: [], watchers: [] } as T;
										}
										if (method === DEVICE_SSH_STATUS_RPC) {
											return { available: true, enabled: true, hosts: [], keyDir: "/tmp", keyPersisted: true, knownHostsPath: "/tmp/kh" } as T;
										}
										if (method === DEVICE_ADB_STATUS_RPC) {
											return { available: true, devices: [], enabled: true, keyDir: "/tmp", keyPersisted: true, mdnsAvailable: false, mdnsServices: [], savedEndpoints: [] } as T;
										}
										if (method === DEVICE_LIST_TOKENS_RPC) return [] as T;
										return { ok: true } as T;
									},
								},
								status: dcPlugin.status,
							}}
						>
							<OverviewPanel />
							{withTakeover ? <TakeoverProbe targetId={targetId} /> : null}
						</PluginPanelProvider>,
					);
				});
			};

			await renderHostTurn(1, "linux:box-1", true);
			// Re-render while WebSocket is still CONNECTING -> must not destroy and recreate WS!
			await renderHostTurn(2, "linux:box-1", true);
			expect(FakeWebSocket.instances).toHaveLength(1);
			const ws1 = FakeWebSocket.instances[0]!;
			expect(ws1.closeCallsWhileConnecting).toBe(0);

			await act(async () => {
				ws1.triggerOpen();
			});

			// 3 more status re-renders after WS OPEN -> zero reconnects, zero extra RPC calls, single subscribe!
			await renderHostTurn(3, "linux:box-1", true);
			await renderHostTurn(4, "linux:box-1", true);
			await renderHostTurn(5, "linux:box-1", true);

			expect(FakeWebSocket.instances).toHaveLength(1);
			expect(rpcCounts.get(DEVICE_SNAPSHOT_RPC)).toBe(1);
			expect(rpcCounts.get(DEVICE_SSH_STATUS_RPC)).toBe(1);
			expect(rpcCounts.get(DEVICE_ADB_STATUS_RPC)).toBe(1);
			expect(rpcCounts.get(DEVICE_LIST_TOKENS_RPC)).toBe(1);
			expect(rpcCounts.get(DEVICE_PREVIEW_TAKEOVER_RPC) ?? 0).toBe(0);

			const ws1Messages = ws1.sent.map((raw) => JSON.parse(raw) as { type: string });
			expect(ws1Messages.filter((m) => m.type === "console.subscribe")).toHaveLength(1);
			expect(ws1Messages.filter((m) => m.type === "console.takeover")).toHaveLength(1);

			// Switch targetId -> creates ws2 in CONNECTING, then unmount immediately while CONNECTING
			await renderHostTurn(6, "linux:box-2", true);
			expect(FakeWebSocket.instances).toHaveLength(2);
			const ws2 = FakeWebSocket.instances[1]!;
			await renderHostTurn(7, "linux:box-2", false);
			expect(ws2.closeCallsWhileConnecting).toBe(0);
			// Once handshake finishes after unmount, ws2 closes cleanly without subscribing
			ws2.triggerOpen();
			expect(ws2.closed).toBe(true);
			expect(ws2.sent).toHaveLength(0);

			await act(async () => {
				root.unmount();
			});
			await Bun.sleep(25);
		} finally {
			(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
			if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWin;
			if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
			else (globalThis as Record<string, unknown>).document = prevDoc;
			if (prevWs === undefined) delete (globalThis as Record<string, unknown>).WebSocket;
			else (globalThis as Record<string, unknown>).WebSocket = prevWs;
			if (prevHtmlEl === undefined) delete (globalThis as Record<string, unknown>).HTMLElement;
			else (globalThis as Record<string, unknown>).HTMLElement = prevHtmlEl;
		}
	});
});
