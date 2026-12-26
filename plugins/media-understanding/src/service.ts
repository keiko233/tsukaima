import { createHash } from "node:crypto";
import {
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginMediaRecord,
	type PluginModelCompleteMessage,
	type PluginModelInfo,
} from "@tsukaima/sdk";
import { MEDIA_ROUTING_POLICIES_BINDING, type PluginRoutingPoliciesPort } from "@tsukaima/sdk";
import {
	MAX_MEDIA_BYTES,
	modalityMatchesKind,
	type MediaModality,
	type MediaUnderstandingConfig,
	type ModalityConfig,
} from "./config.ts";
import {
	MEDIA_UNDERSTANDING_ROUTING_CAPABILITY,
	MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING,
} from "./manifest.ts";

/** Capability tag and input modality a model must advertise to read one modality natively. */
const NATIVE_REQUIREMENTS: Readonly<
	Record<MediaModality, { readonly capability: string; readonly input: MediaModality }>
> = {
	audio: { capability: MODEL_CAPABILITIES.audioInput, input: "audio" },
	image: { capability: MODEL_CAPABILITIES.imageInput, input: "image" },
	video: { capability: MODEL_CAPABILITIES.videoInput, input: "video" },
};

export interface ResolvedTarget {
	readonly modelId: string;
	readonly providerId: string;
}

export type AnalysisOutcome =
	| { readonly ok: true; readonly text: string; readonly via: string }
	| { readonly ok: false; readonly reason: string };

/** Cache key for one analysis: same bytes, same target model, same question. */
function cacheKey(
	mediaId: string,
	target: string,
	question: string,
	promptConstraints: string,
): string {
	const digest = createHash("sha256")
		.update(`${question}\u0000${promptConstraints}`)
		.digest("hex")
		.slice(0, 32);
	return `analysis:${mediaId}:${target}:${digest}`;
}

export interface AnalysisRequest {
	readonly mediaId: string;
	readonly modality: MediaModality;
	readonly question?: string | undefined;
	readonly signal?: AbortSignal | undefined;
}

/**
 * Delegates analysis of an inbound modality to a model that can read it.
 *
 * Selection is explicit configuration first, then the host `media.understand` routing policy,
 * then any catalog model advertising the capability. Video without a native `video-input` model
 * degrades to bounded keyframes read by a vision model, and audio without an `audio-input` model
 * to speech-to-text plus a text summary, so an operator without a media model still gets a real
 * answer instead of a dead end.
 */
export class MediaUnderstandingService {
	readonly #context: PluginContext;
	#config: MediaUnderstandingConfig;

	constructor(context: PluginContext, config: MediaUnderstandingConfig) {
		this.#context = context;
		this.#config = config;
	}

	configure(config: MediaUnderstandingConfig): void {
		this.#config = config;
	}

	get config(): MediaUnderstandingConfig {
		return this.#config;
	}

	/** Enabled modalities, in the order the tool description should mention them. */
	activeModalities(): readonly MediaModality[] {
		return (["video", "audio", "image"] as const).filter(
			(modality) => this.#config.modalities[modality].enabled,
		);
	}

	async analyze(request: AnalysisRequest): Promise<AnalysisOutcome> {
		const media = this.#context.media;
		if (media === undefined) return { ok: false, reason: "media_unavailable" };
		let record: PluginMediaRecord | undefined;
		try {
			record = await media.findById(request.mediaId);
		} catch {
			return { ok: false, reason: "media_unavailable" };
		}
		if (record === undefined) return { ok: false, reason: "media_not_found" };
		if (!modalityMatchesKind(request.modality, record.kind)) {
			return { ok: false, reason: "modality_mismatch" };
		}
		if (record.sizeBytes > MAX_MEDIA_BYTES) return { ok: false, reason: "media_too_large" };
		if (!this.#config.modalities[request.modality].enabled) {
			return { ok: false, reason: "modality_disabled" };
		}

		const question = request.question?.trim() ?? "";
		const key = cacheKey(
			request.mediaId,
			`${request.modality}`,
			question,
			this.#config.promptConstraints,
		);
		if (this.#config.cacheResults) {
			const cached = await this.#context.storage.global.get<string>(key).catch(() => undefined);
			if (typeof cached === "string" && cached.length > 0) {
				this.#context.logger.debug("media analysis served from cache", {
					mediaId: request.mediaId,
					modality: request.modality,
				});
				return { ok: true, text: cached, via: "cache" };
			}
		}

		let bytes: Uint8Array;
		try {
			bytes = await media.readBytes(request.mediaId);
		} catch {
			return { ok: false, reason: "media_unavailable" };
		}

		const outcome = await this.#dispatch(request, record, bytes, question);
		if (outcome.ok && this.#config.cacheResults && outcome.text.trim().length > 0) {
			await this.#context.storage.global.set(key, outcome.text).catch(() => undefined);
		}
		return outcome;
	}

	async #dispatch(
		request: AnalysisRequest,
		record: PluginMediaRecord,
		bytes: Uint8Array,
		question: string,
	): Promise<AnalysisOutcome> {
		const modalityConfig = this.#config.modalities[request.modality];
		const data = Buffer.from(bytes).toString("base64");
		if (request.modality === "video") {
			const native = await this.#resolveTarget(modalityConfig, "video");
			if (native !== undefined) {
				const result = await this.#complete(native, request.modality, data, record, question);
				if (result.ok) return result;
				this.#context.logger.debug("native video analysis failed; falling back to keyframes", {
					modelId: native.modelId,
					providerId: native.providerId,
					reason: result.reason,
				});
			}
			return await this.#keyframes(request, record, bytes, question);
		}
		if (request.modality === "audio") {
			const native = await this.#resolveTarget(modalityConfig, "audio");
			if (native !== undefined) {
				const result = await this.#complete(native, "audio", data, record, question);
				if (result.ok) return result;
				this.#context.logger.debug("native audio analysis failed; falling back to transcription", {
					modelId: native.modelId,
					providerId: native.providerId,
					reason: result.reason,
				});
			}
			return await this.#transcribe(record, bytes, question);
		}
		const vision = await this.#resolveTarget(modalityConfig, "image");
		if (vision === undefined) return { ok: false, reason: "no_capable_model" };
		return await this.#complete(vision, "image", data, record, question);
	}

	async #complete(
		target: ResolvedTarget,
		modality: MediaModality,
		data: string,
		record: PluginMediaRecord,
		question: string,
		signal?: AbortSignal | undefined,
	): Promise<AnalysisOutcome> {
		const instruction = [
			question.length > 0
				? `Answer this question about the attached ${modality}: ${question}`
				: `Describe the attached ${modality}.`,
			this.#config.promptConstraints,
		].join("\n\n");
		const messages: PluginModelCompleteMessage[] = [
			{
				content: [
					{ text: instruction, type: "text" },
					{ data, mimeType: record.mimeType, type: modality },
				],
				role: "user",
			},
		];
		try {
			const result = await this.#context.models.complete({
				messages,
				modelId: target.modelId,
				providerId: target.providerId,
				...(signal === undefined ? {} : { signal }),
			});
			const text = result.text.trim();
			if (text.length === 0) return { ok: false, reason: "empty_analysis" };
			return {
				ok: true,
				text,
				via: `${target.providerId}/${target.modelId} (${modality}-input)`,
			};
		} catch (error) {
			return { ok: false, reason: errorMessage(error) };
		}
	}

	/**
	 * Bounded keyframe extraction through the host binding, then a vision model read. A missing
	 * ffmpeg or an unreadable clip degrades to a clear reason instead of a fabricated answer.
	 */
	async #keyframes(
		request: AnalysisRequest,
		record: PluginMediaRecord,
		bytes: Uint8Array,
		question: string,
	): Promise<AnalysisOutcome> {
		const extract = this.#context.dependencies?.get<
			(input: {
				readonly durationMs?: number | undefined;
				readonly maxFrames?: number | undefined;
				readonly mimeType?: string | undefined;
				readonly video: Uint8Array;
			}) => Promise<readonly Uint8Array[]>
		>(MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING);
		const vision = await this.#resolveTarget(this.#config.modalities.image, "image");
		if (vision === undefined) return { ok: false, reason: "no_capable_model" };
		if (extract === undefined) return { ok: false, reason: "keyframes_unavailable" };
		let frames: readonly Uint8Array[];
		try {
			frames = await extract({
				...(record.durationMs === null ? {} : { durationMs: record.durationMs }),
				maxFrames: this.#config.maxVideoFrames,
				mimeType: record.mimeType,
				video: bytes,
			});
		} catch (error) {
			return { ok: false, reason: errorMessage(error) };
		}
		if (frames.length === 0) return { ok: false, reason: "keyframes_unavailable" };
		const instruction = [
			`The attached images are evenly spaced keyframes from one video${record.durationMs === null ? "" : ` about ${Math.round(record.durationMs / 1000)}s long`}.`,
			question.length > 0
				? `Answer this question about the video: ${question}`
				: "Describe what happens in the video.",
			"Say so plainly when the keyframes do not show enough to answer.",
			this.#config.promptConstraints,
		].join("\n\n");
		const content = [
			{ text: instruction, type: "text" as const },
			...frames.map((frame) => ({
				data: Buffer.from(frame).toString("base64"),
				mimeType: "image/jpeg",
				type: "image" as const,
			})),
		];
		try {
			const result = await this.#context.models.complete({
				messages: [{ content, role: "user" }],
				modelId: vision.modelId,
				providerId: vision.providerId,
				...(request.signal === undefined ? {} : { signal: request.signal }),
			});
			const text = result.text.trim();
			if (text.length === 0) return { ok: false, reason: "empty_analysis" };
			return {
				ok: true,
				text,
				via: `${vision.providerId}/${vision.modelId} (${frames.length} keyframes)`,
			};
		} catch (error) {
			return { ok: false, reason: errorMessage(error) };
		}
	}

	/** Speech-to-text, then a text model turns the transcript into an answer. */
	async #transcribe(
		record: PluginMediaRecord,
		bytes: Uint8Array,
		question: string,
	): Promise<AnalysisOutcome> {
		const audioConfig = this.#config.modalities.audio;
		const policyTarget =
			audioConfig.modelId === undefined
				? await this.#routingPolicyTarget(MODEL_CAPABILITIES.audioTranscribe)
				: undefined;
		const modelId = audioConfig.modelId ?? policyTarget?.modelId;
		const providerId = audioConfig.providerId ?? policyTarget?.providerId;
		let transcript: string;
		try {
			const result = await this.#context.models.transcribeAudio({
				audio: bytes,
				mimeType: record.mimeType,
				...(modelId === undefined ? {} : { modelId }),
				...(providerId === undefined ? {} : { providerId }),
			});
			transcript = result.text.trim();
		} catch (error) {
			return { ok: false, reason: errorMessage(error) };
		}
		if (transcript.length === 0) return { ok: false, reason: "empty_transcript" };
		if (question.length === 0) return { ok: true, text: transcript, via: "audio.transcribe" };
		const summarizer = await this.#resolveTextModel();
		if (summarizer === undefined) return { ok: true, text: transcript, via: "audio.transcribe" };
		try {
			const result = await this.#context.models.complete({
				messages: [
					{
						content: [
							`Answer this question using only the audio transcript below: ${question}`,
							"<transcript>",
							transcript,
							"</transcript>",
							this.#config.promptConstraints,
						].join("\n\n"),
						role: "user",
					},
				],
				modelId: summarizer.modelId,
				providerId: summarizer.providerId,
			});
			const text = result.text.trim();
			if (text.length === 0) return { ok: true, text: transcript, via: "audio.transcribe" };
			return {
				ok: true,
				text,
				via: `audio.transcribe + ${summarizer.providerId}/${summarizer.modelId}`,
			};
		} catch {
			return { ok: true, text: transcript, via: "audio.transcribe" };
		}
	}

	/** Explicit configuration, then the routing policy, then any capable catalog model. */
	async #resolveTarget(
		modalityConfig: ModalityConfig,
		modality: MediaModality,
	): Promise<ResolvedTarget | undefined> {
		if (modalityConfig.modelId !== undefined) {
			const found = await this.#context.models
				.findModel(modalityConfig.modelId, modalityConfig.providerId)
				.catch(() => undefined);
			if (found !== undefined) return { modelId: found.id, providerId: found.providerId };
			this.#context.logger.warn("configured media model is unavailable", {
				modelId: modalityConfig.modelId,
				modality,
				providerId: modalityConfig.providerId ?? null,
			});
			return undefined;
		}
		const requirement = NATIVE_REQUIREMENTS[modality];
		const policy = await this.#routingPolicyTarget();
		if (policy !== undefined) {
			const capable = await this.#isCapable(policy, requirement);
			if (capable) return policy;
		}
		const byCapability = await this.#context.models
			.listModels({ capability: requirement.capability })
			.catch(() => [] as readonly PluginModelInfo[]);
		const first = byCapability[0];
		if (first !== undefined) return { modelId: first.id, providerId: first.providerId };
		const byInput = await this.#context.models
			.listModels({ input: requirement.input })
			.catch(() => [] as readonly PluginModelInfo[]);
		const fallback = byInput[0];
		return fallback === undefined
			? undefined
			: { modelId: fallback.id, providerId: fallback.providerId };
	}

	async #isCapable(
		target: ResolvedTarget,
		requirement: { readonly capability: string; readonly input: MediaModality },
	): Promise<boolean> {
		const found = await this.#context.models
			.findModel(target.modelId, target.providerId)
			.catch(() => undefined);
		if (found === undefined) return false;
		return (
			found.capabilities.includes(requirement.capability) ||
			found.input?.includes(requirement.input) === true
		);
	}

	async #routingPolicyTarget(
		capability: string = MEDIA_UNDERSTANDING_ROUTING_CAPABILITY,
	): Promise<ResolvedTarget | undefined> {
		const policies = this.#context.dependencies?.get<PluginRoutingPoliciesPort>(
			MEDIA_ROUTING_POLICIES_BINDING,
		);
		if (policies === undefined) return undefined;
		try {
			const match = policies.list().find((policy) => policy.capability === capability);
			return match?.primary;
		} catch {
			return undefined;
		}
	}

	async #resolveTextModel(): Promise<ResolvedTarget | undefined> {
		const models = await this.#context.models
			.listModels({ capability: MODEL_CAPABILITIES.basicChat })
			.catch(() => [] as readonly PluginModelInfo[]);
		const first = models[0];
		return first === undefined ? undefined : { modelId: first.id, providerId: first.providerId };
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
