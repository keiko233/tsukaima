import { MODEL_CAPABILITIES, type PluginContext, type PluginModelInfo } from "@tsukaima/sdk";
import { providerMatchesMode, type VideoGenerationConfig } from "./config.ts";

const VIDEO_CAPABILITIES = [
	MODEL_CAPABILITIES.videoGenerate,
	MODEL_CAPABILITIES.videoImageToVideo,
] as const;

export async function listCapabilityModels(
	context: PluginContext,
	config: VideoGenerationConfig,
): Promise<readonly PluginModelInfo[]> {
	const seen = new Map<string, PluginModelInfo>();
	for (const capability of VIDEO_CAPABILITIES) {
		for (const model of await context.models.listModels({ capability })) {
			if (!providerMatchesMode(model.providerId, config.mode)) continue;
			seen.set(`${model.providerId}:${model.id}`, model);
		}
	}
	return [...seen.values()];
}

export async function buildVideoTurnContext(
	context: PluginContext,
	config: VideoGenerationConfig,
): Promise<{ readonly enabled: boolean; readonly entries: readonly string[] }> {
	if (!config.enabled) return { enabled: false, entries: [] };
	const models = await listCapabilityModels(context, config).catch(() => []);
	return {
		enabled: true,
		entries: models
			.slice(0, 8)
			.map(
				(model) =>
					`- video: providerId="${model.providerId}", modelId="${model.id}"${model.name ? ` (${model.name})` : ""}`,
			),
	};
}
