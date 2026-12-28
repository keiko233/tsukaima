import { fileURLToPath } from "node:url";
import { isPlainObject } from "es-toolkit";
import type { PluginContext, TsukaimaPlugin } from "@tsukaima/sdk";
import { parseMediaUnderstandingConfig, type MediaUnderstandingConfig } from "./config.ts";
import { MEDIA_UNDERSTANDING_TOOL, mediaUnderstandingManifest } from "./manifest.ts";
import { capableModelsForModality, registerMediaUnderstandingRpc } from "./rpc.ts";
import { MediaUnderstandingService } from "./service.ts";
import { registerMediaUnderstandingTools } from "./tools.ts";

export {
	MEDIA_UNDERSTANDING_MODEL_NAME,
	MEDIA_UNDERSTANDING_PLUGIN_ID,
	MEDIA_UNDERSTANDING_ROUTING_CAPABILITY,
	MEDIA_UNDERSTANDING_RPC_PREFIX,
	MEDIA_UNDERSTANDING_TOOL,
	MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING,
	mediaUnderstandingManifest,
} from "./manifest.ts";
export {
	DEFAULT_MAX_VIDEO_FRAMES,
	DEFAULT_PROMPT_CONSTRAINTS,
	DEFAULT_TOOL_DESCRIPTION,
	MAX_MAX_VIDEO_FRAMES,
	MAX_MEDIA_BYTES,
	MEDIA_ACTIVATIONS,
	MEDIA_MODALITIES,
	MIN_MAX_VIDEO_FRAMES,
	modalityActive,
	modalityMatchesKind,
	parseMediaUnderstandingConfig,
	type MediaActivation,
	type MediaModality,
	type MediaUnderstandingConfig,
	type ModalityConfig,
} from "./config.ts";
export {
	MEDIA_HINT_MAX_CHARS,
	collectMediaReferences,
	createMediaUnderstandingTurnContext,
	renderMediaUnderstandingHint,
	type ModelInputReader,
} from "./context-provider.ts";
export {
	MediaUnderstandingService,
	type AnalysisOutcome,
	type AnalysisRequest,
	type ResolvedTarget,
} from "./service.ts";
export { registerMediaUnderstandingRpc, type MediaUnderstandingSnapshot } from "./rpc.ts";
export { registerMediaUnderstandingTools } from "./tools.ts";

interface Runtime {
	readonly service: MediaUnderstandingService;
	disposeSettings?: (() => void) | undefined;
}

const runtimes = new WeakMap<PluginContext, Runtime>();

function recordValue(value: unknown): Record<string, unknown> {
	return isPlainObject(value) ? value : {};
}

async function updateStatus(
	context: PluginContext,
	config: MediaUnderstandingConfig,
): Promise<void> {
	const active = config.enabled
		? (["video", "audio", "image"] as const).filter(
				(modality) => config.modalities[modality].enabled,
			)
		: [];
	if (!config.enabled) {
		context.ui.setStatus({
			code: "disabled",
			level: "warning",
			metrics: { activeModalities: 0, maxVideoFrames: config.maxVideoFrames },
			summary: "Media understanding is disabled",
		});
		return;
	}
	if (active.length === 0) {
		context.ui.setStatus({
			code: "no_modalities",
			level: "warning",
			metrics: { activeModalities: 0, maxVideoFrames: config.maxVideoFrames },
			summary: "Every modality is disabled",
		});
		return;
	}
	const catalog = await context.models.listModels().catch(() => []);
	const hasCapableModel = active.some(
		(modality) => capableModelsForModality(catalog, modality).length > 0,
	);
	context.ui.setStatus({
		code: hasCapableModel ? "ready" : "status_no_models",
		level: hasCapableModel ? "ok" : "warning",
		metrics: { activeModalities: active.length, maxVideoFrames: config.maxVideoFrames },
		summary: hasCapableModel
			? `Delegating ${active.join(", ")}`
			: "No model supports the active modalities",
	});
}

export const mediaUnderstandingPlugin: TsukaimaPlugin = {
	manifest: mediaUnderstandingManifest,
	rootDir: fileURLToPath(new URL("../", import.meta.url)),
	async setup(context) {
		const settings = context.settings;
		const raw = settings === undefined ? {} : recordValue(await settings.get());
		const config = parseMediaUnderstandingConfig(raw);
		const service = new MediaUnderstandingService(context, config);
		registerMediaUnderstandingTools(context, service);
		registerMediaUnderstandingRpc(context, service);
		const disposeSettings = settings?.onChange((next) => {
			const updated = parseMediaUnderstandingConfig(recordValue(next));
			service.configure(updated);
			// The model-facing description is config-owned, so re-register on a change.
			context.tools.unregister(MEDIA_UNDERSTANDING_TOOL);
			registerMediaUnderstandingTools(context, service);
			void updateStatus(context, updated);
		});
		const runtime: Runtime = {
			service,
			...(disposeSettings === undefined ? {} : { disposeSettings }),
		};
		runtimes.set(context, runtime);
		await updateStatus(context, config);
		context.logger.info("media understanding ready", {
			activeModalities: service.activeModalities().join(","),
			enabled: config.enabled,
		});
	},
	async teardown(context) {
		const runtime = runtimes.get(context);
		if (runtime === undefined) return;
		runtimes.delete(context);
		runtime.disposeSettings?.();
		context.ui.setStatus(null);
		context.logger.info("media understanding stopped");
	},
};

export default mediaUnderstandingPlugin;
