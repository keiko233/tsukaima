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
