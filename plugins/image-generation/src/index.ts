import { fileURLToPath } from "node:url";
import { isPlainObject } from "es-toolkit";
import type { MessagePart } from "@tsukaima/contracts";
import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginImageGenerateRequest,
	type PluginImageGenerateResult,
	type PluginImageReference,
	type PluginLogger,
	type PluginMediaRecord,
	type PluginModelInfo,
	type PluginRoutingPolicy,
	type PluginRoutingPoliciesPort,
	type PluginRoutingPolicyRef,
	type PluginMediaUsagePort,
	type PluginTool,
	type ToolInvocationContext,
	type ToolResult,
	type TsukaimaPlugin,
} from "@tsukaima/sdk";
import {
	applyPromptConstraints,
	parseImageGenerationConfig,
	providerMatchesMode,
	type ImageGenerationConfig,
} from "./config.ts";
import {
	IMAGE_GENERATION_MODEL_NAME,
	IMAGE_GENERATION_PLUGIN_ID,
	IMAGE_GENERATION_RPC_LIST_MODELS,
	IMAGE_GENERATION_TOOL,
	imageGenerationManifest,
} from "./manifest.ts";

export {
	IMAGE_GENERATION_MODEL_NAME,
	IMAGE_GENERATION_PLUGIN_ID,
	IMAGE_GENERATION_RPC_LIST_MODELS,
	IMAGE_GENERATION_RPC_PREFIX,
	IMAGE_GENERATION_TOOL,
	imageGenerationManifest,
} from "./manifest.ts";
export {
	applyPromptConstraints,
	DEFAULT_IMAGE_TOOL_DESCRIPTION,
	DEFAULT_MAX_IMAGE_COUNT,
	IMAGE_GENERATION_MODES,
	MAX_IMAGE_COUNT_LIMIT,
	isAcpProviderId,
	isApiProviderId,
	parseImageGenerationConfig,
	providerMatchesMode,
	type ImageGenerationConfig,
	type ImageGenerationMode,
} from "./config.ts";

const AUDIT_ACTION = "media.generate_image";
const IMAGE_CAPABILITIES = [
	MODEL_CAPABILITIES.imageGenerate,
	MODEL_CAPABILITIES.imageEdit,
] as const;

const text = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredString(input: Record<string, unknown>, key: string): string {
	const value = optionalString(input, key);
	if (value === undefined) throw new Error(`${key} is required`);
	return value;
}

function optionalInt(input: Record<string, unknown>, key: string): number | undefined {
	const value = input[key];
	return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function optionalStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
	const value = input[key];
	if (!Array.isArray(value)) return undefined;
	const items = value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim());
	return items.length > 0 ? items : undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
	return isPlainObject(value) ? value : {};
}

async function readConfig(context: PluginContext): Promise<ImageGenerationConfig> {
	return parseImageGenerationConfig(recordValue(await context.settings?.get()));
}

function toolsLogger(context: PluginContext): PluginLogger {
	return context.logger.child?.("tools") ?? context.logger;
}

async function resolveReferenceImages(
	context: PluginContext,
	mediaIds: readonly string[] | undefined,
): Promise<readonly PluginImageReference[]> {
	if (mediaIds === undefined || mediaIds.length === 0) return [];
	const media = context.media;
	if (media === undefined) throw new Error("Media access is unavailable");
	const references: PluginImageReference[] = [];
	for (const mediaId of mediaIds) {
		const row = await media.findById(mediaId);
		if (row === undefined) throw new Error(`Reference media ${mediaId} was not found`);
		if (row.kind !== "image" && row.kind !== "sticker") {
			throw new Error(`Reference media ${mediaId} is not an image`);
		}
		references.push({ bytes: await media.readBytes(row.id), mimeType: row.mimeType });
	}
	return references;
}

/** Ordered candidate targets for one capability, filtered by the configured provider mode. */
function policyCandidates(
	policies: readonly PluginRoutingPolicy[],
	capability: string,
	config: ImageGenerationConfig,
): readonly PluginRoutingPolicyRef[] {
	const policy = policies.find((entry) => entry.capability === capability);
	if (policy === undefined) return [];
	return [policy.primary, ...(policy.fallbacks ?? [])].filter((candidate) =>
		providerMatchesMode(candidate.providerId, config.mode),
	);
}

function explicitTarget(
	config: ImageGenerationConfig,
	editing: boolean,
): { readonly modelId?: string; readonly providerId?: string } {
	const providerId = editing ? (config.editProviderId ?? config.providerId) : config.providerId;
	const modelId = editing ? (config.editModelId ?? config.modelId) : config.modelId;
	return {
		...(modelId === undefined ? {} : { modelId }),
		...(providerId === undefined ? {} : { providerId }),
	};
}

/**
 * Runs one generation attempt, walking the routing-policy candidates in order. An explicit
 * tool argument or a pinned setting wins over the policy list, matching the host behavior the
 * removed extension exposed.
 */
async function generateWithPolicy(
	context: PluginContext,
	config: ImageGenerationConfig,
	baseRequest: PluginImageGenerateRequest,
	capability: string,
): Promise<PluginImageGenerateResult> {
	const models = context.models;
	if (baseRequest.providerId !== undefined || baseRequest.modelId !== undefined) {
		return await models.generateImage(baseRequest);
	}
	const policies =
		context.dependencies?.get<PluginRoutingPoliciesPort>(MEDIA_ROUTING_POLICIES_BINDING) ??
		undefined;
	const candidates = policyCandidates(policies?.list() ?? [], capability, config);
	let lastError: unknown;
	for (const candidate of candidates) {
		try {
			return await models.generateImage({
				...baseRequest,
				modelId: candidate.modelId,
				providerId: candidate.providerId,
			});
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError !== undefined) throw lastError;
	return await models.generateImage(baseRequest);
}

async function storeImages(
	context: PluginContext,
	result: PluginImageGenerateResult,
	prompt: string,
	conversationId: string,
): Promise<readonly PluginMediaRecord[]> {
	const media = context.media;
	if (media === undefined) throw new Error("Media access is unavailable");
	const stored: PluginMediaRecord[] = [];
	for (const image of result.images) {
		const metadata = {
			conversationId,
			conversationIds: [conversationId],
			modelId: result.modelId,
			prompt,
			providerId: result.providerId,
			...(image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt }),
		};
		const dimensions = {
			...(image.height === undefined ? {} : { height: image.height }),
			...(image.width === undefined ? {} : { width: image.width }),
		};
		const origin = {
			conversationId,
			model: result.modelId,
			origin: "generated" as const,
			parameters: {
				...dimensions,
				...(image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt }),
			},
			prompt,
			provider: result.providerId,
		};
		if (image.bytes !== undefined) {
			stored.push(
				await media.store({
					bytes: image.bytes,
					...dimensions,
					kind: "image",
					metadata,
					mimeType: image.mimeType,
					origin,
					source: "generated",
				}),
			);
			continue;
		}
		if (image.url !== undefined && media.storeFromUrl !== undefined) {
			stored.push(
				await media.storeFromUrl(image.url, {
					...dimensions,
					kind: "image",
					metadata,
					mimeType: image.mimeType,
					origin,
					source: "generated",
				}),
			);
		}
	}
	return stored;
}

function imageParts(stored: readonly PluginMediaRecord[]): readonly MessagePart[] {
	return stored.map((row) => ({
		mediaId: row.id,
		mimeType: row.mimeType,
		sha256: row.sha256,
		sizeBytes: row.sizeBytes,
		type: "image" as const,
		...(row.height === null ? {} : { height: row.height }),
		...(row.width === null ? {} : { width: row.width }),
	}));
}

function registerTool(context: PluginContext, config: ImageGenerationConfig): void {
	const log = toolsLogger(context);
	const tool: PluginTool = {
		description: config.toolDescription,
		async execute(input, invocation: ToolInvocationContext) {
			const conversationId = invocation.conversationId;
			try {
				if (conversationId === undefined)
					throw new Error("Image generation requires a conversation");
				// Settings are re-read per call so a mode or pin change applies without a restart.
				const current = await readConfig(context);
				if (!current.enabled) throw new Error("Image generation is disabled");
				const prompt = requiredString(input, "prompt");
				const negativePrompt = optionalString(input, "negativePrompt");
				const size = optionalString(input, "size") ?? current.defaultSize;
				const aspectRatio = optionalString(input, "aspectRatio") ?? current.defaultAspectRatio;
				const rawCount = optionalInt(input, "count");
				const count =
					rawCount === undefined ? undefined : Math.max(1, Math.min(current.maxCount, rawCount));
				const modelId = optionalString(input, "modelId");
				const providerId = optionalString(input, "providerId");
				const referenceMediaIds = optionalStringArray(input, "referenceMediaIds");
				const sendToChat = input.sendToChat !== false;
				const signal = invocation.signal;

				const referenceImages = await resolveReferenceImages(context, referenceMediaIds);
				const editing = referenceImages.length > 0;
				const capability = editing
					? MODEL_CAPABILITIES.imageEdit
					: MODEL_CAPABILITIES.imageGenerate;
				const pinned = explicitTarget(current, editing);
				const request: PluginImageGenerateRequest = {
					prompt: applyPromptConstraints(prompt, current.promptConstraints),
					...(aspectRatio === undefined ? {} : { aspectRatio }),
					...(count === undefined ? {} : { count }),
					...(modelId === undefined ? {} : { modelId }),
					...(negativePrompt === undefined ? {} : { negativePrompt }),
					...(providerId === undefined ? {} : { providerId }),
					...(referenceImages.length === 0 ? {} : { referenceImages }),
					...(signal === undefined ? {} : { signal }),
					...(size === undefined ? {} : { size }),
				};
				const requestWithPins: PluginImageGenerateRequest =
					request.providerId !== undefined || request.modelId !== undefined
						? request
						: { ...request, ...pinned };

				const result = await generateWithPolicy(context, current, requestWithPins, capability);
				if (result.images.length === 0) {
					throw new Error("Image provider returned no images");
				}
				context.dependencies?.get<PluginMediaUsagePort>(MEDIA_USAGE_RECORDER_BINDING)?.record({
					capability,
					count: result.images.length,
					modelId: result.modelId,
					providerId: result.providerId,
				});

				const storedImages = await storeImages(context, result, prompt, conversationId);
				if (storedImages.length === 0) {
					throw new Error("Generated image entries had neither bytes nor a url");
				}

				let delivered = false;
				if (sendToChat && context.outbound !== undefined) {
					await context.outbound.sendToConversation({
						conversationId,
						parts: imageParts(storedImages),
					});
					delivered = true;
				}

				await context.audit?.record({
					action: AUDIT_ACTION,
					actorId: conversationId,
					actorKind: "agent",
					payload: {
						count: storedImages.length,
						delivered,
						mediaIds: storedImages.map((stored) => stored.id),
						modelId: result.modelId,
						providerId: result.providerId,
					},
					result: "ok",
					targetId: conversationId,
					targetKind: "conversation",
				});
				log.debug("generated image stored", {
					conversationId,
					count: storedImages.length,
					delivered,
					modelId: result.modelId,
					providerId: result.providerId,
				});

				return text({
					count: storedImages.length,
					delivered,
					mediaIds: storedImages.map((stored) => stored.id),
					modelId: result.modelId,
					providerId: result.providerId,
					revisedPrompts: result.images
						.map((image) => image.revisedPrompt)
						.filter((value): value is string => value !== undefined),
				});
			} catch (error) {
				await context.audit?.record({
					action: AUDIT_ACTION,
					actorId: conversationId ?? "unknown",
					actorKind: "agent",
					payload: { error: errorText(error) },
					reason: errorText(error),
					result: "failed",
					...(conversationId === undefined ? {} : { targetId: conversationId }),
					targetKind: "conversation",
				});
				return text({ error: errorText(error) });
			}
		},
		lazy: true,
		modelName: IMAGE_GENERATION_MODEL_NAME,
		name: IMAGE_GENERATION_TOOL,
		parameters: {
			additionalProperties: false,
			properties: {
				aspectRatio: {
					description: "Optional aspect ratio (e.g. '1:1', '16:9', '9:16').",
					type: "string",
				},
				count: {
					description: "Number of images to generate (1-4). Defaults to 1.",
					maximum: 4,
					minimum: 1,
					type: "integer",
				},
				modelId: {
					description: "Optional specific image model id.",
					type: "string",
				},
				negativePrompt: {
					description: "Optional negative prompt describing what to avoid.",
					type: "string",
				},
				prompt: {
					description: "Text description of the image to generate.",
					type: "string",
				},
				providerId: {
					description:
						"Optional specific model provider id (e.g. 'acp:antigravity', 'acp:codex', or 'openai-compatible').",
					type: "string",
				},
				referenceMediaIds: {
					description: "Optional stored image media IDs for image-to-image editing.",
					items: { type: "string" },
					type: "array",
				},
				sendToChat: {
					description: "When true (default), deliver the generated image(s) to this chat.",
					type: "boolean",
				},
				size: {
					description: "Optional output pixel dimensions (e.g. '1024x1024').",
					type: "string",
				},
			},
			required: ["prompt"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "both",
			timeoutMs: 180_000,
			visibility: "model",
		},
		requiredPermissions: ["tools", "media.write"],
		surface: "both",
	};
	context.tools.register(tool);
}

/** Enabled image-generation models visible to the panel, filtered by the configured mode. */
async function listCapabilityModels(
	context: PluginContext,
	config: ImageGenerationConfig,
): Promise<readonly PluginModelInfo[]> {
	const seen = new Map<string, PluginModelInfo>();
	for (const capability of IMAGE_CAPABILITIES) {
		for (const model of await context.models.listModels({ capability })) {
			if (!providerMatchesMode(model.providerId, config.mode)) continue;
			seen.set(`${model.providerId}:${model.id}`, model);
		}
	}
	return [...seen.values()];
}

interface ImageRuntime {
	readonly disposeSettings: (() => void) | undefined;
}

const runtimes = new WeakMap<PluginContext, ImageRuntime>();

async function updateStatus(context: PluginContext, config: ImageGenerationConfig): Promise<void> {
	if (!config.enabled) {
		context.ui.setStatus({
			code: "status_disabled",
			level: "unknown",
			summary: "Image generation is disabled",
		});
		return;
	}
	const models = await listCapabilityModels(context, config).catch(() => []);
	context.ui.setStatus({
		code: models.length > 0 ? "status_ready" : "status_no_models",
		level: models.length > 0 ? "ok" : "warning",
		metrics: { mode: config.mode, models: models.length },
		summary:
			models.length > 0
				? `${models.length} image model(s) available`
				: "No image-generation model matches the configured mode",
	});
}

export const imageGenerationPlugin: TsukaimaPlugin = {
	manifest: imageGenerationManifest,
	rootDir: fileURLToPath(new URL("../", import.meta.url)),
	async setup(context) {
		const initial = await readConfig(context);
		registerTool(context, initial);
		context.rpc.register(IMAGE_GENERATION_RPC_LIST_MODELS, async () => {
			const config = await readConfig(context);
			return { models: await listCapabilityModels(context, config) };
		});
		context.rpc.register("image-generation.turnContext", async () => {
			const config = await readConfig(context);
			if (!config.enabled) return { enabled: false, entries: [] };
			const models = await listCapabilityModels(context, config).catch(() => []);
			return {
				enabled: true,
				entries: models
					.slice(0, 8)
					.map(
						(model) =>
							`- image: providerId="${model.providerId}", modelId="${model.id}"${model.name ? ` (${model.name})` : ""}`,
					),
			};
		});
		const disposeSettings = context.settings?.onChange(async (next) => {
			const config = parseImageGenerationConfig(recordValue(next));
			// Re-register so the editable tool description reaches the model catalog immediately.
			context.tools.unregister(IMAGE_GENERATION_TOOL);
			registerTool(context, config);
			await updateStatus(context, config);
		});
		runtimes.set(context, { disposeSettings });
		await updateStatus(context, initial);
		context.logger.info("image-generation ready", {
			enabled: initial.enabled,
			mode: initial.mode,
		});
	},
	teardown(context) {
		runtimes.get(context)?.disposeSettings?.();
		runtimes.delete(context);
		context.ui.setStatus(null);
		context.logger.info("image-generation stopped");
	},
};

export default imageGenerationPlugin;
export { IMAGE_GENERATION_PLUGIN_ID as PLUGIN_ID };
