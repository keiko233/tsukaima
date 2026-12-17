/**
 * Capability tags a model provider advertises on its descriptors. They are the contract between
 * plugins and the host: the host selects models by tag instead of assuming that every chat model
 * fits every role. A plugin may still publish arbitrary tags; these are the ones the host
 * understands.
 */
export const MODEL_CAPABILITIES = {
	audioInput: "audio-input",
	audioTranscribe: "audio.transcribe",
	audioTts: "audio.tts",
	basicChat: "basic-chat",
	decisionChoice: "decision.choice",
	/** The vision model used by the device-goal Fast-Path sub-loop. */
	decisionFast: "decision.fast",
	embedding: "embedding",
	imageEdit: "image.edit",
	imageGenerate: "image.generate",
	imageInput: "image-input",
	/** The model supports a full-duplex live audio/video session (mic in, audio out). */
	liveDuplex: "audio.live_duplex",
	/** The model can take part in a live interactive session. */
	liveInteractive: "audio.live_interactive",
	/** The model may run background memory extraction and consolidation. */
	memoryExtract: "memory.extract",
	/** The model may describe or answer questions about inbound media. */
	mediaUnderstand: "media.understand",
	reasoning: "reasoning",
	/** The model may run the busy-run sidechat classifier. */
	sidechat: "chat.sidechat",
	thinking: "thinking",
	toolUse: "tool-use",
	videoInput: "video-input",
	videoGenerate: "video.generate",
	videoImageToVideo: "video.image2video",
	vision: "vision",
} as const;

export type KnownModelCapability = (typeof MODEL_CAPABILITIES)[keyof typeof MODEL_CAPABILITIES];

/** True when a model descriptor carries `capability`; unknown tags are compared verbatim. */
export function hasModelCapability(
	model: { readonly capabilities: readonly string[] },
	capability: string,
): boolean {
	return model.capabilities.includes(capability);
}

/** True when a descriptor advertises image input or a vision capability. */
export function hasVisionInput(model: {
	readonly capabilities: readonly string[];
	readonly input?: readonly string[] | undefined;
}): boolean {
	return (
		model.input?.includes("image") === true ||
		model.capabilities.includes(MODEL_CAPABILITIES.vision) ||
		model.capabilities.includes(MODEL_CAPABILITIES.imageInput)
	);
}

/**
 * True when a descriptor is a default chat model that can see images. `modelType` absent means
 * `chat` in the plugin model contract.
 */
export function isVisionChatModel(model: {
	readonly capabilities: readonly string[];
	readonly input?: readonly string[] | undefined;
	readonly modelType?: string | undefined;
}): boolean {
	return (model.modelType === undefined || model.modelType === "chat") && hasVisionInput(model);
}
