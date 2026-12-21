import type { RealtimeSessionCreateInput } from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";
import { MODEL_CAPABILITIES, type PluginLiveInteractionTool } from "@tsukaima/sdk";
import {
	GEMINI_LIVE_FALLBACK_MODEL,
	resolveGeminiLiveModelId,
} from "../ai-provider-live-gemini.ts";
import { buildDuplexSystemInstruction } from "./duplex-prompt-harness.ts";
import {
	isRecord,
	isTerminalCancelError,
	REALTIME_DEFAULT_SYSTEM_INSTRUCTION,
	REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION,
	RealtimeSessionError,
	type CancelAttemptResult,
	type RealtimeSessionModelBroker,
	type RealtimeSessionPromptContext,
	type RealtimeSessionPromptResolver,
} from "./realtime-session-core.ts";

function quotaFallbackModelId(error: unknown, currentModelId: string): string | undefined {
	if (!isRecord(error) || error.code !== "LIVE_QUOTA_EXHAUSTED") return undefined;
	const preferred =
		typeof error.fallbackModelId === "string" && error.fallbackModelId.trim().length > 0
			? error.fallbackModelId.trim()
			: GEMINI_LIVE_FALLBACK_MODEL;
	return preferred === currentModelId ? undefined : preferred;
}

export async function resolveRealtimeModel(
	broker: RealtimeSessionModelBroker,
	input: RealtimeSessionCreateInput,
): Promise<{ readonly modelId: string; readonly providerId: string }> {
	const models = await broker.listModels({
		capability: MODEL_CAPABILITIES.liveInteractive,
		...(input.providerId === undefined ? {} : { providerId: input.providerId }),
	});
	const eligible = models.filter((model) =>
		model.capabilities.includes(MODEL_CAPABILITIES.liveInteractive),
	);
	if (eligible.length === 0) {
		throw new RealtimeSessionError(
			"MODEL_UNAVAILABLE",
			"No live interaction model is enabled for realtime sessions.",
		);
	}
	const pinned = input.modelId?.trim();
	if (pinned !== undefined && pinned.length > 0 && pinned.toLowerCase() !== "auto") {
		const exact = eligible.find((model) => model.id === pinned);
		if (exact === undefined) {
			throw new RealtimeSessionError(
				"MODEL_UNAVAILABLE",
				`Realtime model "${pinned}" is not available.`,
			);
		}
		return { modelId: exact.id, providerId: exact.providerId };
	}
	const preferredModelId = resolveGeminiLiveModelId({
		actionReliabilityMode: input.actionReliabilityMode,
		languageCode: input.languageCode,
	});
	const preferred = eligible.find((model) => model.id === preferredModelId) ?? eligible[0];
	if (preferred === undefined) {
		throw new RealtimeSessionError("MODEL_UNAVAILABLE", "No live model selected.");
	}
	return { modelId: preferred.id, providerId: preferred.providerId };
}

export async function resolveRealtimePrompt(
	resolver: RealtimeSessionPromptResolver | undefined,
	input: RealtimeSessionCreateInput,
	modelId: string,
	providerId: string,
	authChain?: AuthChain,
): Promise<RealtimeSessionPromptContext> {
	const context = (await resolver?.(
		{
			conversationId: input.conversationId,
			modelId,
			providerId,
			targetId: input.targetId ?? null,
		},
		authChain,
	)) ?? {
		baseInstruction:
			input.targetId === undefined
				? REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION
				: REALTIME_DEFAULT_SYSTEM_INSTRUCTION,
	};
	return {
		baseInstruction: context.baseInstruction,
		...(context.memorySnapshotXml === undefined
			? {}
			: { memorySnapshotXml: context.memorySnapshotXml }),
		...(context.personaName === undefined ? {} : { personaName: context.personaName }),
	};
}

function buildSystemInstruction(
	input: RealtimeSessionCreateInput,
	prompt: RealtimeSessionPromptContext,
	modelId: string,
): string {
	return buildDuplexSystemInstruction({
		backchannelLevel: input.backchannelLevel,
		baseInstruction: prompt.baseInstruction,
		greetFirst: input.greetFirst,
		interruptionLevel: input.interruptionLevel,
		...(prompt.memorySnapshotXml === undefined
			? {}
			: { memorySnapshotXml: prompt.memorySnapshotXml }),
		modelId,
		preset: input.preset,
	});
}

export async function createRealtimeInteraction(input: {
	readonly broker: RealtimeSessionModelBroker;
	readonly createInput: RealtimeSessionCreateInput;
	readonly modelId: string;
	readonly prompt: RealtimeSessionPromptContext;
	readonly providerId: string;
	readonly tools: readonly PluginLiveInteractionTool[];
}) {
	const { broker, createInput, prompt, tools } = input;
	const request = (modelId: string, providerId: string) => ({
		actionReliabilityMode: createInput.actionReliabilityMode,
		enableVideo: createInput.enableVideo,
		...(createInput.languageCode === undefined ? {} : { languageCode: createInput.languageCode }),
		modelId,
		providerId,
		systemInstruction: buildSystemInstruction(createInput, prompt, modelId),
		thinkingLevel: createInput.thinkingLevel,
		...(tools.length === 0 ? {} : { tools }),
		transport: createInput.transport,
		...(createInput.voiceName === undefined ? {} : { voiceName: createInput.voiceName }),
	});
	try {
		return await broker.createLiveInteraction(request(input.modelId, input.providerId));
	} catch (error) {
		const fallbackModelId = quotaFallbackModelId(error, input.modelId);
		if (fallbackModelId === undefined) throw error;
		const fallbackModels = await broker.listModels({
			capability: MODEL_CAPABILITIES.liveInteractive,
			providerId: input.providerId,
		});
		const fallbackProviderId =
			fallbackModels.find((model) => model.id === fallbackModelId)?.providerId ?? input.providerId;
		return await broker.createLiveInteraction(request(fallbackModelId, fallbackProviderId));
	}
}

export async function cancelRealtimeInteraction(
	broker: RealtimeSessionModelBroker,
	interaction: { readonly interactionId: string; readonly providerId: string },
): Promise<CancelAttemptResult> {
	let attempts = 0;
	let fallbackUsed = false;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		attempts += 1;
		try {
			const result = await broker.cancelLiveInteraction({
				interactionId: interaction.interactionId,
				providerId: interaction.providerId,
			});
			fallbackUsed = fallbackUsed || result.fallbackUsed;
			if (result.cancelled) return { attempts, cancelled: true, fallbackUsed };
		} catch (error) {
			if (isTerminalCancelError(error)) break;
		}
	}
	return { attempts, cancelled: false, fallbackUsed };
}
