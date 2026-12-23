import { describe, expect, test } from "bun:test";
import {
	createPluginContext,
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	type PluginContext,
	type PluginImageGenerateRequest,
	type PluginImageGenerateResult,
	type PluginLogger,
	type PluginMediaApi,
	type PluginMediaRecord,
	type PluginModelProvider,
	type PluginOutboundApi,
	type PluginSettingsApi,
	type PluginRoutingPolicy,
} from "@tsukaima/sdk";
import {
	applyPromptConstraints,
	DEFAULT_IMAGE_TOOL_DESCRIPTION,
	imageGenerationPlugin,
	parseImageGenerationConfig,
	providerMatchesMode,
} from "./index.ts";
import { IMAGE_GENERATION_TOOL, imageGenerationManifest } from "./manifest.ts";

const GENERATED_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const REFERENCE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

const quietLogger: PluginLogger = {
	debug: () => {},
	error: () => {},
	info: () => {},
	trace: () => {},
	warn: () => {},
};

interface Harness {
	readonly context: PluginContext;
	readonly outboundParts: { conversationId: string; partTypes: readonly string[] }[];
	readonly requests: PluginImageGenerateRequest[];
	readonly storedMetadata: unknown[];
	readonly usage: { capability: string; count: number }[];
}

function mediaRecord(overrides: Partial<PluginMediaRecord> = {}): PluginMediaRecord {
	return {
		createdAt: "2026-12-08T00:00:00.000Z",
		durationMs: null,
		expiresAt: null,
		height: 512,
		id: "media-1",
		kind: "image",
		mimeType: "image/png",
		sha256: "sha-1",
		sizeBytes: GENERATED_PNG.byteLength,
		source: "generated",
		width: 512,
		...overrides,
	};
}

function createHarness(options: {
	readonly config?: Record<string, unknown>;
	readonly generateImage?: (request: PluginImageGenerateRequest) => PluginImageGenerateResult;
	readonly policies?: readonly PluginRoutingPolicy[];
}): Harness {
	const requests: PluginImageGenerateRequest[] = [];
	const storedMetadata: unknown[] = [];
	const usage: { capability: string; count: number }[] = [];
	const outboundParts: { conversationId: string; partTypes: readonly string[] }[] = [];
	const media: PluginMediaApi = {
		findById: async (mediaId) =>
			mediaId === "reference-1" ? mediaRecord({ id: "reference-1", source: "webui" }) : undefined,
		findBySha: async () => undefined,
		readBytes: async () => REFERENCE_PNG,
		store: async (input) => {
			storedMetadata.push(input.metadata);
			return mediaRecord({ metadata: input.metadata });
		},
		storeFromUrl: async (_url, input) => {
			storedMetadata.push(input.metadata);
			return mediaRecord({ id: "media-url", metadata: input.metadata });
		},
	};
	const outbound: PluginOutboundApi = {
		recordInteraction: async () => {},
		send: async () => ({}),
		sendToConversation: async (input) => {
			outboundParts.push({
				conversationId: input.conversationId,
				partTypes: input.parts.map((part) => part.type),
			});
			return {};
		},
	};
	const settings: PluginSettingsApi<Record<string, unknown>> = {
		get: async () => options.config ?? {},
		onChange: () => () => {},
	};
	const provider: PluginModelProvider = {
		createPort: () => {
			throw new Error("chat port not used");
		},
		generateImage: (request) => {
			requests.push(request);
			return (
				options.generateImage?.(request) ?? {
					images: [{ bytes: GENERATED_PNG, height: 512, mimeType: "image/png", width: 512 }],
					modelId: request.modelId ?? "flux-pro",
					providerId: request.providerId ?? "test-image-provider",
				}
			);
		},
		id: "test-image-provider",
		isConfigured: () => true,
		listModels: () => [
			{
				capabilities: ["image.generate", "image.edit"],
				id: "flux-pro",
				input: ["text", "image"],
				output: ["image"],
			},
		],
	};
	const context = createPluginContext({
		dependencies: {
			get: <T = unknown>(key: string): T | undefined => {
				if (key === MEDIA_ROUTING_POLICIES_BINDING) {
					return { list: () => options.policies ?? [] } as T;
				}
				if (key === MEDIA_USAGE_RECORDER_BINDING) {
					return {
						record: (entry: { capability: string; count: number }) => {
							usage.push({ capability: entry.capability, count: entry.count });
						},
					} as T;
				}
				return undefined;
			},
		},
		grantedPermissions: imageGenerationManifest.permissions,
		logger: quietLogger,
		manifest: imageGenerationManifest,
		media,
		models: {
			cancelVideoJob: async () => {},
			complete: async () => {
				throw new Error("not used");
			},
			decideChoice: async () => {
				throw new Error("not used");
			},
			embed: async () => {
				throw new Error("not used");
			},
			findModel: async () => undefined,
			generateImage: async (request) => provider.generateImage!(request),
			getProvider: (id) => (id === provider.id ? provider : undefined),
			listModels: async () => [
				{
					capabilities: ["image.generate", "image.edit"],
					id: "flux-pro",
					providerId: provider.id,
				},
			],
			listProviders: () => [provider],
			pollVideoJob: async () => {
				throw new Error("not used");
			},
			registerProvider: () => () => {},
			submitVideoJob: async () => {
				throw new Error("not used");
			},
			transcribeAudio: async () => {
				throw new Error("not used");
			},
		},
		outbound,
		pluginId: imageGenerationManifest.name,
		settings: settings as PluginSettingsApi,
	});
	return { context, outboundParts, requests, storedMetadata, usage };
}

async function setup(harness: Harness): Promise<void> {
	await imageGenerationPlugin.setup(harness.context);
}

function toolOf(context: PluginContext) {
	const tool = context.tools.list().find((entry) => entry.name === IMAGE_GENERATION_TOOL);
	if (tool === undefined) throw new Error("generate_image tool missing");
	return tool;
}

function parseOutput(result: { content: readonly { text: string; type: string }[] }): unknown {
	const first = result.content[0];
	return JSON.parse(first?.text ?? "{}") as unknown;
}

describe("image-generation config", () => {
	test("defaults are safe and malformed values fall back", () => {
		const config = parseImageGenerationConfig({});
		expect(config.enabled).toBe(true);
		expect(config.mode).toBe("auto");
		expect(config.maxCount).toBe(4);
		expect(config.toolDescription).toBe(DEFAULT_IMAGE_TOOL_DESCRIPTION);
		const malformed = parseImageGenerationConfig({ maxCount: 99, mode: "nonsense" });
		expect(malformed.maxCount).toBe(4);
		expect(malformed.mode).toBe("auto");
	});

	test("prompt constraints append without rewriting the user prompt", () => {
		expect(applyPromptConstraints("a cat", "no text in image")).toBe("a cat\n\nno text in image");
		expect(applyPromptConstraints("a cat", undefined)).toBe("a cat");
	});

	test("mode filters ACP and API provider families", () => {
		expect(providerMatchesMode("acp:antigravity", "acp")).toBe(true);
		expect(providerMatchesMode("openai-compatible", "acp")).toBe(false);
		expect(providerMatchesMode("openai-compatible", "api")).toBe(true);
		expect(providerMatchesMode("acp:codex", "api")).toBe(false);
		expect(providerMatchesMode("acp:codex", "auto")).toBe(true);
	});
});

describe("image-generation plugin", () => {
	test("registers generate_image with the backward-compatible model name", async () => {
		const harness = createHarness({});
		await setup(harness);
		const tool = toolOf(harness.context);
		expect(tool.modelName).toBe("generate_image");
		expect(tool.surface).toBe("both");
		expect(tool.lazy).toBe(true);
		expect(tool.description).toContain("生图");
		expect(tool.description).toContain("画图");
	});

	test("stores generated bytes, delivers them, and records usage", async () => {
		const harness = createHarness({});
		await setup(harness);
		const result = await toolOf(harness.context).execute(
			{ aspectRatio: "1:1", prompt: "A watercolor landscape", referenceMediaIds: ["reference-1"] },
			{ conversationId: "conv-1" },
		);
		expect(parseOutput(result)).toMatchObject({
			count: 1,
			delivered: true,
			modelId: "flux-pro",
			providerId: "test-image-provider",
		});
		expect(harness.requests[0]?.referenceImages).toHaveLength(1);
		expect(harness.outboundParts).toEqual([{ conversationId: "conv-1", partTypes: ["image"] }]);
		expect(harness.usage).toEqual([{ capability: "image.edit", count: 1 }]);
		expect(harness.storedMetadata[0]).toMatchObject({
			conversationId: "conv-1",
			conversationIds: ["conv-1"],
		});
	});

	test("falls back across routing policies and reports a failure as tool output", async () => {
		const attempted: string[] = [];
		const harness = createHarness({
			generateImage: (request) => {
				attempted.push(`${request.providerId}:${request.modelId}`);
				if (request.providerId === "primary-img") throw new Error("primary rate limited");
				return {
					images: [{ bytes: GENERATED_PNG, mimeType: "image/png" }],
					modelId: request.modelId ?? "backup-model",
					providerId: request.providerId ?? "backup-img",
				};
			},
			policies: [
				{
					capability: "image.generate",
					fallbacks: [{ modelId: "backup-model", providerId: "backup-img" }],
					primary: { modelId: "primary-model", providerId: "primary-img" },
				},
			],
		});
		await setup(harness);
		const result = await toolOf(harness.context).execute(
			{ prompt: "test fallback", sendToChat: false },
			{ conversationId: "conv-1" },
		);
		expect(parseOutput(result)).toMatchObject({ delivered: false, providerId: "backup-img" });
		expect(attempted).toEqual(["primary-img:primary-model", "backup-img:backup-model"]);
	});

	test("mode acp filters out API routing candidates", async () => {
		const attempted: string[] = [];
		const harness = createHarness({
			config: { mode: "acp" },
			generateImage: (request) => {
				attempted.push(`${request.providerId ?? "host"}:${request.modelId ?? "host"}`);
				return {
					images: [{ bytes: GENERATED_PNG, mimeType: "image/png" }],
					modelId: request.modelId ?? "model",
					providerId: request.providerId ?? "provider",
				};
			},
			policies: [
				{
					capability: "image.generate",
					primary: { modelId: "api-model", providerId: "openai-compatible" },
				},
			],
		});
		await setup(harness);
		await toolOf(harness.context).execute(
			{ prompt: "filtered", sendToChat: false },
			{ conversationId: "conv-1" },
		);
		// The API policy candidate is filtered out, so the host resolves the provider itself.
		expect(attempted).toEqual(["host:host"]);
	});

	test("applies configured defaults, pins, and prompt constraints", async () => {
		const harness = createHarness({
			config: {
				defaultAspectRatio: "16:9",
				defaultSize: "1024x1024",
				modelId: "pinned-model",
				promptConstraints: "no watermark",
				providerId: "pinned-provider",
			},
		});
		await setup(harness);
		await toolOf(harness.context).execute({ prompt: "a cat" }, { conversationId: "conv-1" });
		expect(harness.requests[0]).toMatchObject({
			aspectRatio: "16:9",
			modelId: "pinned-model",
			prompt: "a cat\n\nno watermark",
			providerId: "pinned-provider",
			size: "1024x1024",
		});
	});

	test("a disabled plugin refuses the call instead of generating", async () => {
		const harness = createHarness({ config: { enabled: false } });
		await setup(harness);
		const result = await toolOf(harness.context).execute(
			{ prompt: "nope" },
			{ conversationId: "conv-1" },
		);
		expect(parseOutput(result)).toMatchObject({ error: "Image generation is disabled" });
		expect(harness.requests).toHaveLength(0);
	});

	test("clamps count to the configured maximum", async () => {
		const harness = createHarness({ config: { maxCount: 2 } });
		await setup(harness);
		await toolOf(harness.context).execute(
			{ count: 4, prompt: "many", sendToChat: false },
			{ conversationId: "conv-1" },
		);
		expect(harness.requests[0]?.count).toBe(2);
	});
});
