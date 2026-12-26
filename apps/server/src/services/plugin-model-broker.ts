import {
	cancelVideoJobPluginModel,
	collectPluginModels,
	completePluginModel,
	decideChoicePluginModel,
	generateImagePluginModel,
	pollVideoJobPluginModel,
	submitVideoJobPluginModel,
	synthesizeSpeechPluginModel,
	type PluginDecisionChoiceRequest,
	type PluginDecisionChoiceResult,
	type PluginImageGenerateRequest,
	type PluginImageGenerateResult,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCancelInteractionResult,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveCreateInteractionResult,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveMintEphemeralTokenResult,
	type PluginLiveOpenServerWebSocketRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
	type PluginLiveRevokeEphemeralTokenResult,
	type PluginLiveServerWebSocket,
	type PluginLiveSessionProvider,
	type PluginModelCompleteRequest,
	type PluginModelCompleteResult,
	type PluginModelInfo,
	type PluginModelProvider,
	type PluginModelQuery,
	type PluginModelRegistry,
	type PluginSpeechSynthesizeRequest,
	type PluginSpeechSynthesizeResult,
	type PluginVideoGenerateRequest,
	type PluginVideoJobHandle,
	type PluginVideoJobStatus,
} from "@tsukaima/sdk";

export interface PluginModelBrokerOptions {
	readonly onHostModelMessage?: (message: unknown, capability: string) => void;
	readonly onModelMessage?: (message: unknown, pluginId: string) => void;
}

/**
 * Owns plugin- and host-registered model providers and routes host/plugin model
 * requests (completion, choice, embeddings, transcription, image, speech, video).
 */
export class PluginModelBroker {
	readonly #providers = new Map<string, PluginModelProvider>();
	readonly #owners = new Map<string, string>();
	readonly #onHostModelMessage: ((message: unknown, capability: string) => void) | undefined;
	readonly #onModelMessage: ((message: unknown, pluginId: string) => void) | undefined;

	constructor(options: PluginModelBrokerOptions = {}) {
		this.#onHostModelMessage = options.onHostModelMessage;
		this.#onModelMessage = options.onModelMessage;
	}

	providers(): readonly PluginModelProvider[] {
		return [...this.#providers.values()];
	}

	provider(providerId: string): PluginModelProvider | undefined {
		return this.#providers.get(providerId);
	}

	providerIdsForOwner(ownerId: string): readonly string[] {
		return [...this.#owners.entries()]
			.filter(([, owner]) => owner === ownerId)
			.map(([providerId]) => providerId);
	}

	registerProvider(ownerId: string, provider: PluginModelProvider): () => void {
		if (this.#providers.has(provider.id)) {
			throw new Error(`Model provider ${provider.id} is already registered`);
		}
		this.#providers.set(provider.id, provider);
		this.#owners.set(provider.id, ownerId);
		return () => {
			this.#providers.delete(provider.id);
			this.#owners.delete(provider.id);
		};
	}

	removeByOwner(ownerId: string): void {
		for (const [providerId, owner] of this.#owners) {
			if (owner !== ownerId) continue;
			this.#providers.delete(providerId);
			this.#owners.delete(providerId);
		}
	}

	clear(): void {
		this.#providers.clear();
		this.#owners.clear();
	}

	async listModels(query?: PluginModelQuery): Promise<readonly PluginModelInfo[]> {
		const catalog = await collectPluginModels(this.#providers.values(), query);
		return catalog.map((model) => {
			const ownerId = this.#owners.get(model.providerId);
			return ownerId === undefined ? model : { ...model, pluginId: ownerId };
		});
	}

	async completeHost(
		request: PluginModelCompleteRequest,
		capability: string,
	): Promise<PluginModelCompleteResult> {
		return await completePluginModel(this.#providers, request, {
			onMessage: (message) => this.#onHostModelMessage?.(message, capability),
		});
	}

	async decideChoiceHost(
		request: PluginDecisionChoiceRequest,
		capability = "decision.choice",
	): Promise<PluginDecisionChoiceResult> {
		return await decideChoicePluginModel(this.#providers, request, {
			onMessage: (message) => this.#onHostModelMessage?.(message, capability),
		});
	}

	async generateImage(request: PluginImageGenerateRequest): Promise<PluginImageGenerateResult> {
		return await generateImagePluginModel(this.#providers, request);
	}

	async synthesizeSpeech(
		request: PluginSpeechSynthesizeRequest,
	): Promise<PluginSpeechSynthesizeResult> {
		return await synthesizeSpeechPluginModel(this.#providers, request);
	}

	async submitVideoJob(request: PluginVideoGenerateRequest): Promise<PluginVideoJobHandle> {
		return await submitVideoJobPluginModel(this.#providers, request);
	}

	async pollVideoJob(
		handle: PluginVideoJobHandle,
		signal?: AbortSignal,
	): Promise<PluginVideoJobStatus> {
		return await pollVideoJobPluginModel(this.#providers, handle, signal);
	}

	async cancelVideoJob(handle: PluginVideoJobHandle): Promise<void> {
		await cancelVideoJobPluginModel(this.#providers, handle);
	}

	async createLiveInteraction(
		request: PluginLiveCreateInteractionRequest,
	): Promise<PluginLiveCreateInteractionResult> {
		const liveSession = await this.#liveSession(request);
		return await liveSession.createLiveInteraction(request);
	}

	async mintLiveEphemeralToken(
		request: PluginLiveMintEphemeralTokenRequest,
	): Promise<PluginLiveMintEphemeralTokenResult> {
		const liveSession = await this.#liveSession(request);
		return await liveSession.mintLiveEphemeralToken(request);
	}

	async revokeLiveEphemeralToken(
		request: PluginLiveRevokeEphemeralTokenRequest,
	): Promise<PluginLiveRevokeEphemeralTokenResult> {
		const liveSession = await this.#liveSession(request);
		return await liveSession.revokeLiveEphemeralToken(request);
	}

	async cancelLiveInteraction(
		request: PluginLiveCancelInteractionRequest,
	): Promise<PluginLiveCancelInteractionResult> {
		const liveSession = await this.#liveSession(request);
		return await liveSession.cancelLiveInteraction(request);
	}

	async openLiveServerWebSocket(
		request: PluginLiveOpenServerWebSocketRequest,
	): Promise<PluginLiveServerWebSocket> {
		const liveSession = await this.#liveSession(request);
		return await liveSession.openLiveServerWebSocket(request);
	}

	/** Builds the scoped `context.models` API exposed to a specific plugin. */
	forPlugin(pluginId: string): PluginModelRegistry {
		return {
			getProvider: (id: string) => this.#providers.get(id),
			listProviders: () => [...this.#providers.values()],
			listModels: (query?: PluginModelQuery) => this.listModels(query),
			findModel: async (modelId: string, providerId?: string) => {
				const catalog = await collectPluginModels(
					this.#providers.values(),
					providerId === undefined ? {} : { providerId },
				);
				const found = catalog.find((model) => model.id === modelId);
				if (found === undefined) return undefined;
				const ownerId = this.#owners.get(found.providerId);
				return ownerId === undefined ? found : { ...found, pluginId: ownerId };
			},
			complete: async (request: PluginModelCompleteRequest) =>
				await completePluginModel(
					this.#providers,
					request,
					this.#onModelMessage === undefined
						? {}
						: {
								onMessage: (message) => {
									this.#onModelMessage?.(message, pluginId);
								},
							},
				),
			embed: async (request: Parameters<NonNullable<PluginModelProvider["embed"]>>[0]) => {
				return await this.#runEmbedding(request);
			},
			embedding: async (request: Parameters<NonNullable<PluginModelProvider["embed"]>>[0]) => {
				return await this.#runEmbedding(request);
			},
			transcribeAudio: async (
				request: Parameters<NonNullable<PluginModelProvider["transcribeAudio"]>>[0],
			) => {
				return await this.#runAudioTranscribe(request);
			},
			audioTranscribe: async (
				request: Parameters<NonNullable<PluginModelProvider["transcribeAudio"]>>[0],
			) => {
				return await this.#runAudioTranscribe(request);
			},
			decideChoice: async (request: PluginDecisionChoiceRequest) =>
				await decideChoicePluginModel(
					this.#providers,
					request,
					this.#onModelMessage === undefined
						? {}
						: {
								onMessage: (message) => {
									this.#onModelMessage?.(message, pluginId);
								},
							},
				),
			synthesizeSpeech: async (request: PluginSpeechSynthesizeRequest) =>
				await synthesizeSpeechPluginModel(this.#providers, request),
			generateImage: async (request: PluginImageGenerateRequest) =>
				await generateImagePluginModel(this.#providers, request),
			submitVideoJob: async (request: PluginVideoGenerateRequest) =>
				await submitVideoJobPluginModel(this.#providers, request),
			pollVideoJob: async (handle: PluginVideoJobHandle, signal?: AbortSignal) =>
				await pollVideoJobPluginModel(this.#providers, handle, signal),
			cancelVideoJob: async (handle: PluginVideoJobHandle) => {
				await cancelVideoJobPluginModel(this.#providers, handle);
			},
			registerProvider: (provider: PluginModelProvider): (() => void) =>
				this.registerProvider(pluginId, provider),
		};
	}

	async #providersForCapability(
		modelId: string | undefined,
		capability: string,
	): Promise<readonly PluginModelProvider[]> {
		const providers = [...this.#providers.values()];
		const matching: PluginModelProvider[] = [];
		const fallback: PluginModelProvider[] = [];
		for (const provider of providers) {
			if ((await provider.isConfigured?.()) === false) continue;
			let descriptors:
				| Awaited<ReturnType<NonNullable<PluginModelProvider["listModels"]>>>
				| undefined;
			try {
				descriptors = await provider.listModels?.();
			} catch {
				descriptors = undefined;
			}
			if (descriptors === undefined) {
				fallback.push(provider);
				continue;
			}
			const matches =
				modelId === undefined
					? descriptors.some((model) => model.capabilities.includes(capability))
					: descriptors.some(
							(model) => model.id === modelId && model.capabilities.includes(capability),
						);
			if (matches) matching.push(provider);
		}
		return matching.length > 0 ? matching : fallback;
	}

	async #liveSession(request: {
		readonly providerId?: string | undefined;
	}): Promise<PluginLiveSessionProvider> {
		if (request.providerId !== undefined) {
			const provider = this.#providers.get(request.providerId);
			if (provider === undefined) throw new Error("Model provider is not registered");
			if ((await provider.isConfigured?.()) === false) {
				throw new Error("Live interaction provider is not configured");
			}
			if (provider.liveSession === undefined) {
				throw new Error("Model provider does not support live interactions");
			}
			return provider.liveSession;
		}
		let unconfigured = false;
		for (const provider of this.#providers.values()) {
			if (provider.liveSession === undefined) continue;
			if ((await provider.isConfigured?.()) === false) {
				unconfigured = true;
				continue;
			}
			return provider.liveSession;
		}
		throw new Error(
			unconfigured
				? "Live interaction provider is not configured"
				: "No live interaction provider is registered",
		);
	}

	async #runEmbedding(request: Parameters<NonNullable<PluginModelProvider["embed"]>>[0]) {
		const candidates = await this.#providersForCapability(request.modelId, "embedding");
		let lastError: unknown;
		for (const provider of candidates) {
			try {
				if (provider.embed !== undefined) return await provider.embed(request);
				if (provider.embedding !== undefined) return await provider.embedding.embed(request);
			} catch (error) {
				lastError = error;
			}
		}
		if (lastError instanceof Error) throw lastError;
		throw new Error(`No embedding provider for ${request.modelId ?? "default"}`);
	}

	async #runAudioTranscribe(
		request: Parameters<NonNullable<PluginModelProvider["transcribeAudio"]>>[0],
	) {
		const explicit =
			request.providerId === undefined ? undefined : this.#providers.get(request.providerId);
		const candidates =
			explicit !== undefined && (await explicit.isConfigured?.()) !== false
				? [explicit]
				: await this.#providersForCapability(request.modelId, "audio.transcribe");
		let lastError: unknown;
		for (const provider of candidates) {
			try {
				if (provider.transcribeAudio !== undefined) return await provider.transcribeAudio(request);
				if (provider.audioTranscribe !== undefined) {
					return await provider.audioTranscribe.transcribeAudio(request);
				}
			} catch (error) {
				lastError = error;
			}
		}
		if (lastError instanceof Error) throw lastError;
		throw new Error(`No audio-transcribe provider for ${request.modelId ?? "default"}`);
	}
}
