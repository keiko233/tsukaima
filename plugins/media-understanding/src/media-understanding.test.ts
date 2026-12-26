import { describe, expect, test } from "bun:test";
import {
	createPluginContext,
	MEDIA_ROUTING_POLICIES_BINDING,
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginContext,
	type PluginLogger,
	type PluginMediaRecord,
	type PluginModelCompleteRequest,
	type PluginModelInfo,
} from "@tsukaima/sdk";
import { pluginManifestSchema } from "@tsukaima/sdk/manifest";
import {
	mediaUnderstandingPlugin,
	parseMediaUnderstandingConfig,
	renderMediaUnderstandingHint,
} from "./index.ts";
import {
	MEDIA_UNDERSTANDING_MODEL_NAME,
	MEDIA_UNDERSTANDING_TOOL,
	mediaUnderstandingManifest,
} from "./manifest.ts";

const quietLogger: PluginLogger = {
	debug: () => {},
	error: () => {},
	info: () => {},
	trace: () => {},
	warn: () => {},
};

interface FakeMedia {
	readonly bytes: Uint8Array;
	readonly record: PluginMediaRecord;
}

function fakeMedia(kind: PluginMediaRecord["kind"], mimeType: string): FakeMedia {
	const bytes = new Uint8Array([1, 2, 3, 4]);
	return {
		bytes,
		record: {
			createdAt: "2026-01-01T00:00:00.000Z",
			durationMs: kind === "video" ? 12_000 : null,
			expiresAt: null,
			height: null,
			id: `media-${kind}`,
			kind,
			mimeType,
			sha256: "a".repeat(64),
			sizeBytes: bytes.byteLength,
			source: "channel",
			width: null,
		},
	};
}

interface Harness {
	readonly audits: AuditEntry[];
	readonly completions: PluginModelCompleteRequest[];
	readonly context: PluginContext;
	readonly transcriptions: unknown[];
}

function makeContext(options: {
	readonly completions?: (request: PluginModelCompleteRequest) => string;
	readonly frames?: readonly Uint8Array[];
	readonly media: FakeMedia;
	readonly models: readonly PluginModelInfo[];
	readonly policies?: readonly {
		readonly capability: string;
		readonly primary: { readonly modelId: string; readonly providerId: string };
	}[];
	readonly recentParts?: readonly unknown[];
	readonly settings?: Record<string, unknown>;
	readonly transcribe?: (audio: Uint8Array) => string;
}): Harness {
	const audits: AuditEntry[] = [];
	const completions: PluginModelCompleteRequest[] = [];
	const transcriptions: unknown[] = [];
	const context = createPluginContext({
		audit: { record: async (entry) => void audits.push(entry) },
		conversations: {
			get: async () => undefined,
			getPolicy: async () => {
				throw new Error("not used");
			},
			list: async () => [],
			recentMessages: async () =>
				(
					options.recentParts ?? [
						{ mediaId: options.media.record.id, type: options.media.record.kind },
					]
				).map((part, index) => ({
					direction: "inbound" as const,
					deliveryStatus: null,
					id: `message-${index}`,
					kind: "text",
					occurredAt: "2026-01-01T00:00:00.000Z",
					parts: [part as never],
					platformMessageId: null,
					senderDisplayName: null,
					textPreview: "",
				})),
			submitBackgroundTurn: async () => {
				throw new Error("not used");
			},
		},
		dependencies: {
			get: <T = unknown>(key: string): T | undefined => {
				if (key === "media.videoFrames") {
					return (async () => options.frames ?? []) as T;
				}
				if (key === MEDIA_ROUTING_POLICIES_BINDING) {
					return { list: () => options.policies ?? [] } as T;
				}
				return undefined;
			},
		},
		grantedPermissions: mediaUnderstandingManifest.permissions,
		logger: quietLogger,
		manifest: mediaUnderstandingManifest,
		media: {
			findById: async (mediaId: string) =>
				mediaId === options.media.record.id ? options.media.record : undefined,
			findBySha: async () => undefined,
			readBytes: async () => options.media.bytes,
			store: async () => options.media.record,
		},
		models: {
			cancelVideoJob: async () => {},
			complete: async (request: PluginModelCompleteRequest) => {
				completions.push(request);
				return {
					modelId: request.modelId ?? "unknown",
					providerId: request.providerId ?? "unknown",
					text: options.completions?.(request) ?? "a synthetic description",
				};
			},
			decideChoice: async () => {
				throw new Error("not used");
			},
			embed: async () => {
				throw new Error("not used");
			},
			findModel: async (modelId: string, providerId?: string) =>
				options.models.find(
					(model) =>
						model.id === modelId && (providerId === undefined || model.providerId === providerId),
				),
			generateImage: async () => {
				throw new Error("not used");
			},
			getProvider: () => undefined,
			listModels: async (query?: { readonly capability?: string; readonly input?: string }) =>
				options.models.filter((model) => {
					if (query?.capability !== undefined) {
						return model.capabilities.includes(query.capability);
					}
					if (query?.input !== undefined)
						return model.input?.includes(query.input as never) === true;
					return true;
				}),
			listProviders: () => [],
			pollVideoJob: async () => {
				throw new Error("not used");
			},
			registerProvider: () => () => {},
			submitVideoJob: async () => {
				throw new Error("not used");
			},
			transcribeAudio: async (request: { readonly audio: Uint8Array }) => {
				transcriptions.push(request);
				return {
					modelId: "whisper",
					providerId: "provider-a",
					text: options.transcribe?.(request.audio) ?? "synthetic spoken words",
				};
			},
		},
		pluginId: "media-understanding",
		settings: {
			get: async () => options.settings ?? {},
			onChange: () => () => {},
		},
	});
	return { audits, completions, context, transcriptions };
}

async function invoke(
	context: PluginContext,
	input: Record<string, unknown>,
): Promise<{ readonly text: string }> {
	const result = await context.tools.invoke(MEDIA_UNDERSTANDING_TOOL, input, {
		conversationId: "conversation-1",
	});
	if (!result.ok) throw new Error(`tool invocation failed: ${result.reason}`);
	const first = result.result.content[0];
	return { text: first?.text ?? "" };
}

const videoModel: PluginModelInfo = {
	capabilities: ["basic-chat", "video-input"],
	id: "video-model",
	input: ["text", "video"],
	providerId: "provider-a",
};

const visionModel: PluginModelInfo = {
	capabilities: ["basic-chat", "image-input", "vision"],
	id: "vision-model",
	input: ["text", "image"],
	providerId: "provider-a",
};

const audioModel: PluginModelInfo = {
	capabilities: ["basic-chat", "audio-input"],
	id: "audio-model",
	input: ["text", "audio"],
	providerId: "provider-a",
};

const transcribeModel: PluginModelInfo = {
	capabilities: ["audio.transcribe"],
	id: "whisper",
	input: ["text"],
	providerId: "provider-a",
};

describe("media understanding config", () => {
	test("manifest matches the packaged tsukaima.plugin.json", async () => {
		const packaged = (await Bun.file(
			new URL("../tsukaima.plugin.json", import.meta.url),
		).json()) as unknown;
		expect(pluginManifestSchema.parse(packaged)).toEqual(mediaUnderstandingManifest);
	});

	test("defaults to enabled, cached, and activated only when unsupported", () => {
		const config = parseMediaUnderstandingConfig(undefined);
		expect(config.enabled).toBe(true);
		expect(config.cacheResults).toBe(true);
		expect(config.maxVideoFrames).toBe(4);
		for (const modality of ["video", "audio", "image"] as const) {
			expect(config.modalities[modality]).toEqual({
				activation: "when_unsupported",
				enabled: true,
			});
		}
	});

	test("clamps the keyframe budget and keeps explicit targets", () => {
		const config = parseMediaUnderstandingConfig({
			maxVideoFrames: 999,
			modalities: {
				video: {
					activation: "always",
					enabled: false,
					modelId: "video-model",
					providerId: "provider-a",
				},
			},
		});
		expect(config.maxVideoFrames).toBe(16);
		expect(config.modalities.video).toEqual({
			activation: "always",
			enabled: false,
			modelId: "video-model",
			providerId: "provider-a",
		});
		expect(parseMediaUnderstandingConfig({ maxVideoFrames: 0 }).maxVideoFrames).toBe(1);
	});
});

describe("media understanding turn context", () => {
	const config = parseMediaUnderstandingConfig(undefined);

	test("names the media ids of modalities the active model cannot read", () => {
		const hint = renderMediaUnderstandingHint({
			config,
			modelInputs: ["text", "image"],
			parts: [
				{ mediaId: "media-video", type: "video" },
				{ mediaId: "media-audio", type: "audio" },
			],
		});
		expect(hint).toContain(MEDIA_UNDERSTANDING_MODEL_NAME);
		expect(hint).toContain("mediaId=media-video");
		expect(hint).toContain("mediaId=media-audio");
	});

	test("stays silent for modalities the model already reads", () => {
		expect(
			renderMediaUnderstandingHint({
				config,
				modelInputs: ["text", "image", "video"],
				parts: [{ mediaId: "media-video", type: "video" }],
			}),
		).toBeUndefined();
	});

	test("stays silent when the model inputs are unknown", () => {
		expect(
			renderMediaUnderstandingHint({
				config,
				modelInputs: undefined,
				parts: [{ mediaId: "media-video", type: "video" }],
			}),
		).toBeUndefined();
	});

	test("honors an always activation and a disabled modality", () => {
		const always = parseMediaUnderstandingConfig({
			modalities: { video: { activation: "always" } },
		});
		expect(
			renderMediaUnderstandingHint({
				config: always,
				modelInputs: ["text", "video"],
				parts: [{ mediaId: "media-video", type: "video" }],
			}),
		).toContain("mediaId=media-video");

		const disabled = parseMediaUnderstandingConfig({ modalities: { video: { enabled: false } } });
		expect(
			renderMediaUnderstandingHint({
				config: disabled,
				modelInputs: ["text"],
				parts: [{ mediaId: "media-video", type: "video" }],
			}),
		).toBeUndefined();
	});

	test("ignores parts whose bytes are not in the media store", () => {
		expect(
			renderMediaUnderstandingHint({
				config,
				modelInputs: ["text"],
				parts: [{ sourceUrl: "https://cdn.example/a.mp4", type: "video" }],
			}),
		).toBeUndefined();
	});

	test("skips audio parts that already have a transcript", () => {
		expect(
			renderMediaUnderstandingHint({
				config,
				modelInputs: ["text"],
				parts: [
					{
						mediaId: "media-audio-1",
						mimeType: "audio/mpeg",
						transcript: "已经转写好的语音指令",
						transcriptStatus: "ok",
						type: "audio",
					},
				],
			}),
		).toBeUndefined();
	});
});

describe("understand_media tool", () => {
	test("delegates video to a native video-input model", async () => {
		const media = fakeMedia("video", "video/mp4");
		const harness = makeContext({ media, models: [videoModel, visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, {
			mediaId: media.record.id,
			question: "what happens?",
		});
		expect(result.text).toContain("a synthetic description");
		expect(result.text).toContain("video-input");
		const request = harness.completions[0];
		expect(request?.modelId).toBe("video-model");
		const content = request?.messages[0]?.content;
		expect(Array.isArray(content) ? content[1] : undefined).toEqual({
			data: Buffer.from(media.bytes).toString("base64"),
			mimeType: "video/mp4",
			type: "video",
		});
		expect(JSON.stringify(request?.messages)).toContain("what happens?");
	});

	test("falls back to keyframes for a vision model when no video-input model exists", async () => {
		const media = fakeMedia("video", "video/mp4");
		const frames = [new Uint8Array([9, 9]), new Uint8Array([8, 8])];
		const harness = makeContext({ frames, media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("2 keyframes");
		const content = harness.completions[0]?.messages[0]?.content;
		expect(
			Array.isArray(content) ? content.filter((part) => part.type === "image") : [],
		).toHaveLength(2);
	});

	test("reports a clear reason when no keyframes can be extracted", async () => {
		const media = fakeMedia("video", "video/mp4");
		const harness = makeContext({ frames: [], media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("keyframes_unavailable");
	});

	test("delegates audio to a native audio-input model", async () => {
		const media = fakeMedia("audio", "audio/ogg");
		const harness = makeContext({ media, models: [audioModel, transcribeModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("audio-input");
		expect(harness.transcriptions).toHaveLength(0);
	});

	test("falls back to transcription when no audio-input model exists", async () => {
		const media = fakeMedia("audio", "audio/ogg");
		const harness = makeContext({ media, models: [transcribeModel, visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("synthetic spoken words");
		expect(harness.transcriptions).toHaveLength(1);
	});

	test("forwards the audio.transcribe routing policy model and provider on transcription fallback", async () => {
		const media = fakeMedia("audio", "audio/ogg");
		const harness = makeContext({
			media,
			models: [transcribeModel, visionModel],
			policies: [
				{
					capability: MODEL_CAPABILITIES.audioTranscribe,
					primary: { modelId: "FunAudioLLM/SenseVoiceSmall", providerId: "sf-stt" },
				},
			],
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("synthetic spoken words");
		expect(harness.transcriptions[0]).toMatchObject({
			modelId: "FunAudioLLM/SenseVoiceSmall",
			providerId: "sf-stt",
		});
	});

	test("delegates an image to a vision model", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("image-input");
		const content = harness.completions[0]?.messages[0]?.content;
		expect(Array.isArray(content) ? content[1]?.type : undefined).toBe("image");
	});

	test("caches one analysis and reuses it for a repeated question", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		await invoke(harness.context, { mediaId: media.record.id, question: "what color?" });
		const second = await invoke(harness.context, {
			mediaId: media.record.id,
			question: "what color?",
		});
		expect(harness.completions).toHaveLength(1);
		expect(second.text).toContain("cache");
	});

	test("skips the cache when caching is disabled", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({
			media,
			models: [visionModel],
			settings: { cacheResults: false },
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		await invoke(harness.context, { mediaId: media.record.id });
		await invoke(harness.context, { mediaId: media.record.id });
		expect(harness.completions).toHaveLength(2);
	});

	test("denies a media id the caller's conversation never referenced", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({
			media,
			models: [visionModel],
			recentParts: [{ mediaId: "media-other", type: "image" }],
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("media_not_in_conversation");
		expect(harness.audits[0]).toMatchObject({
			action: "media-understanding.inspect",
			result: "denied",
		});
		expect(harness.completions).toHaveLength(0);
	});

	test("allows a media id the caller's conversation did reference", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({
			media,
			models: [visionModel],
			recentParts: [{ mediaId: media.record.id, type: "image" }],
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("a synthetic description");
	});

	test("refuses a modality that does not match the stored media kind", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, {
			mediaId: media.record.id,
			modality: "video",
		});
		expect(result.text).toContain("modality_mismatch");
		expect(harness.completions).toHaveLength(0);
	});

	test("reports an unknown media id instead of calling a model", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: "media-missing" });
		expect(result.text).toContain("media_not_found");
		expect(harness.completions).toHaveLength(0);
	});

	test("requires a media id", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, {});
		expect(result.text).toContain("media_id_required");
	});

	test("reports when no capable model is configured", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("no_capable_model");
	});

	test("honors an explicitly configured target model", async () => {
		const media = fakeMedia("image", "image/png");
		const second: PluginModelInfo = {
			capabilities: ["basic-chat", "image-input"],
			id: "pinned-model",
			input: ["text", "image"],
			providerId: "provider-b",
		};
		const harness = makeContext({
			media,
			models: [visionModel, second],
			settings: { modalities: { image: { modelId: "pinned-model", providerId: "provider-b" } } },
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		await invoke(harness.context, { mediaId: media.record.id });
		expect(harness.completions[0]?.modelId).toBe("pinned-model");
		expect(harness.completions[0]?.providerId).toBe("provider-b");
	});

	test("registers a chat-surface deferred tool with the model-facing name", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const tool = harness.context.tools
			.list()
			.find((entry) => entry.name === MEDIA_UNDERSTANDING_TOOL);
		expect(tool?.modelName).toBe(MEDIA_UNDERSTANDING_MODEL_NAME);
		expect(tool?.policy?.surface).toBe("chat");
		expect(tool?.policy?.lazy).toBe(true);
	});

	test("does not call a model when the plugin is disabled", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({
			media,
			models: [visionModel],
			settings: { enabled: false },
		});
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = await invoke(harness.context, { mediaId: media.record.id });
		expect(result.text).toContain("disabled");
		expect(harness.completions).toHaveLength(0);
	});

	test("exposes a turn-context RPC that renders the hint", async () => {
		const media = fakeMedia("image", "image/png");
		const harness = makeContext({ media, models: [visionModel] });
		await mediaUnderstandingPlugin.setup(harness.context);
		const result = (await (
			harness.context.rpc as unknown as {
				invoke(method: string, input?: unknown): Promise<unknown>;
			}
		).invoke("turnContext", {
			modelInputs: ["text"],
			parts: [{ mediaId: "media-video", type: "video" }],
		})) as { readonly text?: string };
		expect(result.text).toContain("mediaId=media-video");
	});

	test("allows conversation-scoped tool media (including SHA-256 deduplicated channel rows) and denies other conversations", async () => {
		const base = fakeMedia("image", "image/png");
		for (const source of ["generated", "channel"] as const) {
			const scopedMedia: FakeMedia = {
				bytes: base.bytes,
				record: {
					...base.record,
					metadata: {
						conversationId: "conversation-1",
						conversationIds: ["conversation-other", "conversation-1"],
					},
					source,
				},
			};
			const harness = makeContext({ media: scopedMedia, models: [visionModel], recentParts: [] });
			await mediaUnderstandingPlugin.setup(harness.context);
			const allowed = await invoke(harness.context, { mediaId: scopedMedia.record.id });
			expect(allowed.text).toContain("a synthetic description");
			const denied = await harness.context.tools.invoke(
				MEDIA_UNDERSTANDING_TOOL,
				{ mediaId: scopedMedia.record.id },
				{ conversationId: "conversation-2" },
			);
			expect(denied.ok && denied.result.content[0]?.text).toContain("media_not_in_conversation");
		}
	});
});
