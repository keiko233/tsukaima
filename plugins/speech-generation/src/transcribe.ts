import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginMediaRecord,
	type PluginMediaUsagePort,
	type PluginModelProvider,
	type PluginRoutingPoliciesPort,
} from "@tsukaima/sdk";

export interface DecodedBase64Audio {
	readonly bytes: Uint8Array;
	readonly detectedMime?: string | undefined;
}

export interface SpeechTranscribeJobInput {
	/** When true, stores media and returns empty text instead of throwing when no STT model is configured. */
	readonly allowUnconfigured?: boolean | undefined;
	readonly audio: Uint8Array;
	readonly durationMs?: number | undefined;
	readonly fileName?: string | undefined;
	readonly mimeType?: string | undefined;
	readonly modelId?: string | undefined;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly storeMedia?: boolean | undefined;
}

export interface SpeechTranscribeOutcome {
	readonly durationMs?: number | undefined;
	readonly language?: string | undefined;
	readonly media?: PluginMediaRecord | undefined;
	readonly mimeType: string;
	readonly modelId?: string | undefined;
	readonly providerId?: string | undefined;
	readonly text: string;
	readonly transcribed: boolean;
}

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export function decodeBase64AudioPayload(raw: string): DecodedBase64Audio {
	const trimmed = raw.trim();
	if (trimmed.startsWith("data:")) {
		const comma = trimmed.indexOf(",");
		if (comma < 0) throw new Error("Invalid data URL payload");
		const header = trimmed.slice(5, comma);
		const mime = header.split(";")[0]?.trim();
		const b64 = trimmed.slice(comma + 1).replace(/\s+/gu, "");
		const bytes = new Uint8Array(Buffer.from(b64, "base64"));
		return {
			bytes,
			...(mime && mime.length > 0 ? { detectedMime: mime } : {}),
		};
	}
	const bytes = new Uint8Array(Buffer.from(trimmed.replace(/\s+/gu, ""), "base64"));
	return { bytes };
}

function supportsTranscribe(provider: PluginModelProvider): boolean {
	return provider.transcribeAudio !== undefined || provider.audioTranscribe !== undefined;
}

export class SpeechTranscribeService {
	readonly #context: PluginContext;

	constructor(options: { readonly context: PluginContext }) {
		this.#context = options.context;
	}

	async transcribe(input: SpeechTranscribeJobInput): Promise<SpeechTranscribeOutcome> {
		if (input.audio.byteLength === 0) {
			throw new Error("Audio payload is empty");
		}
		if (input.audio.byteLength > MAX_AUDIO_BYTES) {
			throw new Error("Audio payload exceeds 25 MB limit");
		}
		const mimeType =
			input.mimeType !== undefined && input.mimeType.trim().length > 0
				? input.mimeType.trim()
				: "audio/wav";

		let media: PluginMediaRecord | undefined;
		if (input.storeMedia === true) {
			if (this.#context.media === undefined) {
				throw new Error("MediaService is unavailable in speech-generation context");
			}
			media = await this.#context.media.store({
				bytes: input.audio,
				...(input.durationMs !== undefined &&
				Number.isFinite(input.durationMs) &&
				input.durationMs > 0
					? { durationMs: Math.round(input.durationMs) }
					: {}),
				kind: "audio",
				metadata: {
					...(input.fileName ? { fileName: input.fileName } : {}),
					purpose: "voice-input",
				},
				mimeType,
				origin: {
					origin: "uploaded",
					parameters: {
						...(input.durationMs !== undefined &&
						Number.isFinite(input.durationMs) &&
						input.durationMs > 0
							? { durationMs: Math.round(input.durationMs) }
							: {}),
						...(input.fileName ? { fileName: input.fileName } : {}),
						purpose: "voice-input",
					},
				},
				source: "webui",
			});
		}

		const targets = await this.#resolveTargets({
			...(input.modelId === undefined ? {} : { modelId: input.modelId }),
			...(input.providerId === undefined ? {} : { providerId: input.providerId }),
		});

		const errors: string[] = [];
		for (const target of targets) {
			if (input.signal?.aborted === true) {
				throw new Error("Audio transcription aborted");
			}
			try {
				if ((await target.provider.isConfigured?.()) === false) continue;
				const req = {
					audio: input.audio,
					mimeType,
					...(target.modelId === undefined ? {} : { modelId: target.modelId }),
					providerId: target.provider.id,
					...(input.signal === undefined ? {} : { signal: input.signal }),
				};
				const result =
					target.provider.transcribeAudio !== undefined
						? await target.provider.transcribeAudio(req)
						: await target.provider.audioTranscribe!.transcribeAudio(req);
				const text = result.text.trim();
				this.#recordUsage(result.providerId, result.modelId);
				return {
					...(input.durationMs === undefined ? {} : { durationMs: Math.round(input.durationMs) }),
					...(result.language === undefined ? {} : { language: result.language }),
					...(media === undefined ? {} : { media }),
					mimeType,
					modelId: result.modelId,
					providerId: result.providerId,
					text,
					transcribed: true,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				errors.push(
					`${target.provider.id}${target.modelId ? `/${target.modelId}` : ""}: ${message}`,
				);
			}
		}

		if (input.allowUnconfigured === true) {
			return {
				...(input.durationMs === undefined ? {} : { durationMs: Math.round(input.durationMs) }),
				...(media === undefined ? {} : { media }),
				mimeType,
				text: "",
				transcribed: false,
			};
		}

		if (errors.length > 0) {
			throw new Error(`Audio transcription failed (${errors.join("; ")})`);
		}
		throw new Error("No configured speech-to-text (audio.transcribe) provider is available");
	}

	async #resolveTargets(explicit: {
		readonly modelId?: string | undefined;
		readonly providerId?: string | undefined;
	}): Promise<
		ReadonlyArray<{
			readonly modelId?: string | undefined;
			readonly provider: PluginModelProvider;
		}>
	> {
		const providers = this.#context.models.listProviders();
		const byId = new Map(providers.map((provider) => [provider.id, provider]));
		const targets: Array<{
			readonly modelId?: string | undefined;
			readonly provider: PluginModelProvider;
		}> = [];
		const seen = new Set<string>();
		const pushTarget = (provider: PluginModelProvider | undefined, modelId?: string): void => {
			if (provider === undefined || !supportsTranscribe(provider)) return;
			const key = `${provider.id}\0${modelId ?? ""}`;
			if (seen.has(key)) return;
			seen.add(key);
			targets.push(modelId === undefined ? { provider } : { modelId, provider });
		};

		if (explicit.providerId !== undefined) {
			pushTarget(byId.get(explicit.providerId), explicit.modelId);
			return targets;
		}
		if (explicit.modelId !== undefined) {
			const matched = await this.#context.models.findModel(explicit.modelId).catch(() => undefined);
			if (matched !== undefined) {
				pushTarget(byId.get(matched.providerId), matched.id);
			}
			for (const provider of providers) {
				pushTarget(provider, explicit.modelId);
			}
			return targets;
		}

		const routingPort = this.#context.dependencies?.get<PluginRoutingPoliciesPort>(
			MEDIA_ROUTING_POLICIES_BINDING,
		);
		const policy = (routingPort?.list() ?? []).find(
			(entry) => entry.capability === MODEL_CAPABILITIES.audioTranscribe,
		);
		if (policy !== undefined) {
			pushTarget(byId.get(policy.primary.providerId), policy.primary.modelId);
			for (const fb of policy.fallbacks ?? []) {
				pushTarget(byId.get(fb.providerId), fb.modelId);
			}
		}

		const advertisedModels = await this.#context.models
			.listModels({ capability: MODEL_CAPABILITIES.audioTranscribe })
			.catch(() => []);
		for (const model of advertisedModels) {
			pushTarget(byId.get(model.providerId), model.id);
		}
		for (const provider of providers) {
			if (![...seen].some((key) => key.startsWith(`${provider.id}\0`))) {
				pushTarget(provider);
			}
		}
		return targets;
	}

	#recordUsage(providerId: string, modelId: string): void {
		const recorder = this.#context.dependencies?.get<PluginMediaUsagePort>(
			MEDIA_USAGE_RECORDER_BINDING,
		);
		recorder?.record({
			capability: MODEL_CAPABILITIES.audioTranscribe,
			count: 1,
			modelId,
			providerId,
		});
	}
}
