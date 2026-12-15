import type { TanStackConversationHost } from "@tsukaima/core";
import { skillsTurnContextResultSchema } from "@tsukaima/contracts";
import type { TsukaimaDatabase } from "@tsukaima/db";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import {
	parseImageGenerationConfig,
	providerMatchesMode as imageProviderMatchesMode,
} from "@tsukaima-plugin/image-generation";
import {
	parseVideoGenerationConfig,
	providerMatchesMode as videoProviderMatchesMode,
} from "@tsukaima-plugin/video-generation";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { DrizzleContextProvider } from "../services/context-provider.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import { readOneBotAdminConfig } from "../services/im-caller-context.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";
import type { PromptService } from "../services/prompts.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

async function readMediaPluginConfig<T>(input: {
	readonly parse: (raw: unknown) => T;
	readonly pluginHost: PluginHost;
	readonly pluginId: string;
	readonly pluginSettings: PluginSettingsStore;
	readonly runtimeLog: Logger;
}): Promise<T | undefined> {
	if (input.pluginHost.context(input.pluginId) === undefined) return undefined;
	try {
		return input.parse(await input.pluginSettings.read(input.pluginId));
	} catch (error) {
		input.runtimeLog.debug("media plugin settings unavailable", {
			error: error instanceof Error ? error.message : String(error),
			pluginId: input.pluginId,
		});
		return undefined;
	}
}

async function renderMediaGenerationHints(input: {
	readonly pluginHost: PluginHost;
	readonly pluginSettings: PluginSettingsStore;
	readonly runtimeLog: Logger;
}): Promise<string | undefined> {
	const imageConfig = await readMediaPluginConfig({
		parse: parseImageGenerationConfig,
		pluginHost: input.pluginHost,
		pluginId: "image-generation",
		pluginSettings: input.pluginSettings,
		runtimeLog: input.runtimeLog,
	});
	const videoConfig = await readMediaPluginConfig({
		parse: parseVideoGenerationConfig,
		pluginHost: input.pluginHost,
		pluginId: "video-generation",
		pluginSettings: input.pluginSettings,
		runtimeLog: input.runtimeLog,
	});
	const imageEnabled =
		imageConfig !== undefined &&
		imageConfig.enabled &&
		input.pluginHost.context("image-generation") !== undefined;
	const videoEnabled =
		videoConfig !== undefined &&
		videoConfig.enabled &&
		input.pluginHost.context("video-generation") !== undefined;
	if (!imageEnabled && !videoEnabled) return undefined;
	const entries: string[] = [];
	let hasImage = false;
	let hasVideo = false;
	for (const provider of input.pluginHost.modelProviders()) {
		const canImage =
			imageEnabled &&
			imageConfig !== undefined &&
			imageProviderMatchesMode(provider.id, imageConfig.mode) &&
			(provider.generateImage !== undefined || provider.imageGenerate !== undefined);
		const canVideo =
			videoEnabled &&
			videoConfig !== undefined &&
			videoProviderMatchesMode(provider.id, videoConfig.mode) &&
			(provider.submitVideoJob !== undefined || provider.videoGenerate !== undefined);
		if (!canImage && !canVideo) continue;
		try {
			if ((await provider.isConfigured?.()) === false) continue;
			const descriptors = (await provider.listModels?.()) ?? [];
			const imageModels = descriptors.filter(
				(descriptor) =>
					descriptor.capabilities.includes(MODEL_CAPABILITIES.imageGenerate) ||
					descriptor.capabilities.includes(MODEL_CAPABILITIES.imageEdit),
			);
			const videoModels = descriptors.filter(
				(descriptor) =>
					descriptor.capabilities.includes(MODEL_CAPABILITIES.videoGenerate) ||
					descriptor.capabilities.includes(MODEL_CAPABILITIES.videoImageToVideo),
			);
			if (canImage && imageModels.length > 0) {
				hasImage = true;
				for (const model of imageModels) {
					entries.push(
						`- image: providerId="${provider.id}", modelId="${model.id}"${model.name ? ` (${model.name})` : ""}`,
					);
					if (entries.length >= 8) break;
				}
			} else if (canImage && descriptors.length === 0) {
				hasImage = true;
				entries.push(`- image: providerId="${provider.id}"`);
			}
			if (entries.length < 8 && canVideo && videoModels.length > 0) {
				hasVideo = true;
				for (const model of videoModels) {
					entries.push(
						`- video: providerId="${provider.id}", modelId="${model.id}"${model.name ? ` (${model.name})` : ""}`,
					);
					if (entries.length >= 8) break;
				}
			} else if (entries.length < 8 && canVideo && descriptors.length === 0) {
				hasVideo = true;
				entries.push(`- video: providerId="${provider.id}"`);
			}
		} catch {
			// Ignore transient provider listing errors while rendering turn context.
		}
		if (entries.length >= 8) break;
	}
	let speechHint: string | undefined;
	if (
		(await input.pluginSettings.isEnabled("speech-generation")) &&
		input.pluginHost.context("speech-generation") !== undefined
	) {
		try {
			const raw = await input.pluginHost.invokeRpc("speech-generation.turnContext", {});
			const candidate =
				typeof raw === "object" && raw !== null
					? (raw as { readonly text?: unknown }).text
					: undefined;
			if (typeof candidate === "string" && candidate.trim().length > 0) {
				speechHint = candidate.trim();
			}
		} catch {
			// Ignore transient speech turn-context RPC errors.
		}
	}
	if (!hasImage && !hasVideo && speechHint === undefined) return undefined;
	const blocks: string[] = [];
	if (hasImage || hasVideo) {
		const toolsToUse = [
			...(hasImage ? ["generate_image (for generating or editing images)"] : []),
			...(hasVideo ? ["generate_video and video_job_status (for generating videos)"] : []),
		].join(" and ");
		blocks.push(
			`Media generation tools available via tool_search: load and call ${toolsToUse} directly when a user asks to draw, generate, or edit images or videos—never claim you cannot generate media, and do not spawn a workspace/sandbox for ordinary image/video generation. Pass providerId/modelId when the user asks for a specific backend (such as acp:antigravity for agy or acp:codex for codex):`,
			...entries,
		);
	}
	if (speechHint !== undefined) {
		blocks.push(speechHint);
	}
	const text = blocks.join("\n");
	return text.length <= 1_400 ? text : text.slice(0, 1_400);
}

async function renderWorkspaceModelHints(pluginHost: PluginHost): Promise<string | undefined> {
	const entries: string[] = [];
	for (const provider of pluginHost.modelProviders()) {
		if (!provider.id.startsWith("acp:") && provider.runWorkspaceTurn === undefined) continue;
		try {
			if ((await provider.isConfigured?.()) === false) continue;
			const models = (await provider.listModels?.()) ?? [];
			if (models.length === 0) continue;
			for (const model of models) {
				const caps = model.capabilities.slice(0, 6).join(", ");
				entries.push(
					`- modelProvider="${provider.id}", model="${model.id}"${caps.length > 0 ? ` (${caps})` : ""}`,
				);
				if (entries.length >= 8) break;
			}
		} catch {
			// Ignore transient provider listing errors while rendering turn context.
		}
		if (entries.length >= 8) break;
	}
	if (entries.length === 0) return undefined;
	const text = [
		"External workspace/sandbox executors available (pass modelProvider and optional model to workspace_spawn or sandbox_spawn when delegating coding, file, or scripting tasks; for image or video generation, prefer generate_image / generate_video):",
		...entries,
	].join("\n");
	return text.length <= 1_000 ? text : text.slice(0, 1_000);
}

export function createLifecycleContextProvider(input: {
	readonly activeModelTarget: () =>
		| { readonly modelId: string; readonly providerId: string }
		| undefined;
	readonly config: TsukaimaConfig;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly conversationGate?: () =>
		| {
				readonly usesDecisionModel?: (
					policy: import("@tsukaima/contracts").ConversationGatePolicy,
				) => Promise<boolean>;
		  }
		| undefined;
	readonly conversationPolicy: ConversationPolicyService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly pluginHost: () => PluginHost;
	readonly pluginSettings: () => PluginSettingsStore;
	readonly prompts: PromptService;
	readonly runtimeLog: Logger;
	readonly turnAuth: TurnAuthTracker;
}): DrizzleContextProvider {
	return new DrizzleContextProvider({
		renderSystem: (id) => input.prompts.renderSystem(id),
		renderPrompt: (key) => input.prompts.render(key),
		completeText: async (request) => {
			const target = request.model ?? input.activeModelTarget();
			if (target === undefined || target.providerId === "fake") return undefined;
			const result = await input.pluginHost().completeModel(
				{
					maxTokens: request.maxTokens,
					messages: [
						{ content: request.system, role: "system" },
						{ content: request.prompt, role: "user" },
					],
					modelId: target.modelId,
					providerId: target.providerId,
					...(request.signal === undefined ? {} : { signal: request.signal }),
				},
				MODEL_CAPABILITIES.basicChat,
			);
			return result.text;
		},
		database: input.domainDatabase,
		logger: input.runtimeLog,
		timeZone: input.config.timeZone,
		policyService: input.conversationPolicy,
		usesDecisionModel: async (gatePolicy) => {
			const gate = input.conversationGate?.();
			if (gate?.usesDecisionModel === undefined) return false;
			return gate.usesDecisionModel(gatePolicy);
		},
		stickerPolicy: async () => {
			const pluginSettings = input.pluginSettings();
			const pluginHost = input.pluginHost();
			if (!(await pluginSettings.isEnabled("sticker-meme"))) {
				return { enabled: false, promptEnabled: false };
			}
			if (pluginHost.context("sticker-meme") === undefined) {
				return { enabled: false, promptEnabled: false };
			}
			const settings = await pluginSettings.read("sticker-meme");
			const promptEnabled = settings.promptEnabled !== false;
			const result = await pluginHost.invokeRpc("sticker-meme.hints", { limit: 1 });
			const record =
				typeof result === "object" && result !== null
					? (result as {
							readonly captions?: unknown;
							readonly packs?: unknown;
							readonly prompt?: unknown;
						})
					: {};
			const captions = Array.isArray(record.captions) ? record.captions : [];
			const packs = Array.isArray(record.packs) ? record.packs : [];
			const hasStickers = packs.length > 0 || captions.length > 0;
			const prompt =
				typeof record.prompt === "string" && record.prompt.trim().length > 0
					? record.prompt.trim()
					: undefined;
			return {
				enabled: true,
				hasStickers,
				...(prompt === undefined ? {} : { prompt }),
				promptEnabled,
			};
		},
		capabilitySwitches: async () => {
			const pluginSettings = input.pluginSettings();
			let promptAgentAccess = false;
			try {
				promptAgentAccess = input.prompts.agentAccess();
			} catch {
				promptAgentAccess = false;
			}
			return {
				chatHistoryEnabled: await pluginSettings.isEnabled("chat-history"),
				memoryEnabled: await pluginSettings.isEnabled("memory"),
				promptAgentAccess,
			};
		},
		stickerHints: async () => {
			const pluginSettings = input.pluginSettings();
			const pluginHost = input.pluginHost();
			if (!(await pluginSettings.isEnabled("sticker-meme"))) return undefined;
			if (pluginHost.context("sticker-meme") === undefined) return undefined;
			const result = await pluginHost.invokeRpc("sticker-meme.hints", { limit: 3 });
			if (typeof result !== "object" || result === null) return undefined;
			const record = result as {
				readonly captions?: unknown;
				readonly packs?: unknown;
			};
			const captions = Array.isArray(record.captions)
				? record.captions.filter((entry): entry is string => typeof entry === "string")
				: undefined;
			const packs = Array.isArray(record.packs)
				? record.packs.flatMap((entry) => {
						if (typeof entry !== "object" || entry === null) return [];
						const item = entry as { readonly itemCount?: unknown; readonly name?: unknown };
						if (typeof item.name !== "string" || typeof item.itemCount !== "number") return [];
						return [{ itemCount: item.itemCount, name: item.name }];
					})
				: undefined;
			return {
				...(captions === undefined ? {} : { captions }),
				...(packs === undefined ? {} : { packs }),
			};
		},
		skillCatalog: async (surface, isAdmin) => {
			const pluginSettings = input.pluginSettings();
			const pluginHost = input.pluginHost();
			if (!(await pluginSettings.isEnabled("skills"))) return undefined;
			if (pluginHost.context("skills") === undefined) return undefined;
			const raw = await pluginHost.invokeRpc("skills.turnContext", {
				isAdmin,
				surface,
			});
			const parsed = skillsTurnContextResultSchema.safeParse(raw);
			return parsed.success ? parsed.data.text : undefined;
		},
		onebotAdminConfig: async () => await readOneBotAdminConfig(input.pluginSettings()),
		resolveAdminCaller: async (conversationId) => {
			const caller = await input.turnAuth.resolveToolCallerContext(conversationId);
			if (caller.chatKind === "webui") return true;
			return (
				(caller.chatKind === "private" || caller.chatKind === "group") &&
				caller.isAdmin === true &&
				caller.senderPlatformId !== undefined
			);
		},
		mediaGenerationHints: async () =>
			await renderMediaGenerationHints({
				pluginHost: input.pluginHost(),
				pluginSettings: input.pluginSettings(),
				runtimeLog: input.runtimeLog,
			}),
		activeModelInputs: async () => {
			const ref = input.conversationHost()?.defaultModelRef;
			if (ref === undefined) return undefined;
			try {
				const catalog = await input.pluginHost().listModels({ providerId: ref.providerId });
				return catalog.find((entry) => entry.id === ref.modelId)?.input;
			} catch {
				return undefined;
			}
		},
		mediaUnderstandingHints: async (hintInput) => {
			const pluginSettings = input.pluginSettings();
			const pluginHost = input.pluginHost();
			if (!(await pluginSettings.isEnabled("media-understanding"))) return undefined;
			if (pluginHost.context("media-understanding") === undefined) return undefined;
			const raw = await pluginHost.invokeRpc("media-understanding.turnContext", {
				modelInputs: hintInput.modelInputs ?? null,
				parts: hintInput.parts,
			});
			if (typeof raw !== "object" || raw === null) return undefined;
			const text = (raw as { readonly text?: unknown }).text;
			return typeof text === "string" && text.trim().length > 0 ? text : undefined;
		},
		deviceControlHints: async () => {
			const pluginSettings = input.pluginSettings();
			const pluginHost = input.pluginHost();
			if (!(await pluginSettings.isEnabled("device-control"))) return undefined;
			if (pluginHost.context("device-control") === undefined) return undefined;
			const raw = await pluginHost.invokeRpc("device-control.turnContext", {});
			if (typeof raw !== "object" || raw === null) return undefined;
			const text = (raw as { readonly text?: unknown }).text;
			return typeof text === "string" && text.trim().length > 0 ? text : undefined;
		},
		workspaceModelHints: async () => await renderWorkspaceModelHints(input.pluginHost()),
	});
}
