import { z } from "zod";
import { messagePartSchema } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES, type PluginContext } from "@tsukaima/sdk";
import type { MediaModality } from "./config.ts";
import { renderMediaUnderstandingHint } from "./context-provider.ts";
import type { MediaUnderstandingService } from "./service.ts";

const turnContextInputSchema = z.object({
	modelInputs: z.array(z.string()).nullable().optional(),
	parts: z.array(z.unknown()).default([]),
});

/** Capability tags the settings page filters each modality's model picker by. */
const MODALITY_CAPABILITIES: Readonly<Record<MediaModality, readonly string[]>> = {
	audio: [MODEL_CAPABILITIES.audioInput, MODEL_CAPABILITIES.audioTranscribe],
	image: [MODEL_CAPABILITIES.imageInput, MODEL_CAPABILITIES.vision],
	video: [MODEL_CAPABILITIES.videoInput, MODEL_CAPABILITIES.imageInput],
};

export interface MediaModelOption {
	readonly id: string;
	readonly name?: string;
	readonly providerId: string;
}

export interface MediaUnderstandingSnapshot {
	readonly activeModalities: readonly MediaModality[];
	readonly cacheResults: boolean;
	readonly enabled: boolean;
	readonly maxVideoFrames: number;
	readonly models: Readonly<Record<MediaModality, readonly MediaModelOption[]>>;
}

export function capableModelsForModality<
	T extends { readonly capabilities: readonly string[]; readonly input?: readonly string[] },
>(catalog: readonly T[], modality: MediaModality): T[] {
	return catalog.filter((model) => {
		if (modality === "video") {
			return (
				model.capabilities.includes(MODEL_CAPABILITIES.videoInput) ||
				model.input?.includes("video") === true
			);
		}
		return MODALITY_CAPABILITIES[modality].some((capability) =>
			model.capabilities.includes(capability),
		);
	});
}

/** WebUI procedures for the plugin page. Every method is read-only. */
export function registerMediaUnderstandingRpc(
	context: PluginContext,
	service: MediaUnderstandingService,
): void {
	context.rpc.register("turnContext", async (input) => {
		const parsed = turnContextInputSchema.parse(input);
		const parts = parsed.parts.flatMap((entry) => {
			const checked = messagePartSchema.safeParse(entry);
			return checked.success ? [checked.data] : [];
		});
		const text = renderMediaUnderstandingHint({
			config: service.config,
			modelInputs: parsed.modelInputs ?? undefined,
			parts,
		});
		return text === undefined ? {} : { text };
	});

	context.rpc.register("snapshot", async (): Promise<MediaUnderstandingSnapshot> => {
		const catalog = await context.models.listModels().catch(() => []);
		const optionsFor = (modality: MediaModality): readonly MediaModelOption[] =>
			capableModelsForModality(catalog, modality).map((model) => ({
				id: model.id,
				...(model.name === undefined ? {} : { name: model.name }),
				providerId: model.providerId,
			}));
		const models: Record<MediaModality, readonly MediaModelOption[]> = {
			audio: optionsFor("audio"),
			image: optionsFor("image"),
			video: optionsFor("video"),
		};
		const config = service.config;
		return {
			activeModalities: service.activeModalities(),
			cacheResults: config.cacheResults,
			enabled: config.enabled,
			maxVideoFrames: config.maxVideoFrames,
			models,
		};
	});
}
