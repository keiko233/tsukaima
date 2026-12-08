import { describe, expect, mock, spyOn, test } from "bun:test";
import {
	createPluginContext,
	pluginManifestSchema,
	type PluginLogger,
	type PluginModelProvider,
} from "@tsukaima/sdk";
import {
	createOpenAiCompatibleModel,
	modelCapabilities,
	modelInputModalities,
	modelOutputModalities,
	openAiCompatibleProviderIdForProfile,
	resolveModelApiMode,
	resolveOpenAiCompatibleConfig,
	resolveOpenAiCompatibleProfiles,
	toPluginModelDescriptor,
} from "./config.ts";
import { discoverOpenAiCompatibleModels, syncOpenAiCompatibleModels } from "./discovery.ts";
import { openAiCompatiblePlugin } from "./index.ts";
import { OPENAI_COMPATIBLE_PROVIDER_ID, openAiCompatibleManifest } from "./manifest.ts";

interface LogRecord {
	readonly details?: unknown;
	readonly level: string;
	readonly message: string;
}

function createRecordingLogger(records: LogRecord[]): PluginLogger {
	const write =
		(level: string) =>
		(message: string, details?: unknown): void => {
			records.push({ details, level, message });
		};
	return {
		debug: write("debug"),
		error: write("error"),
		info: write("info"),
		trace: write("trace"),
		warn: write("warn"),
	};
}

function findRecord(records: readonly LogRecord[], message: string): LogRecord | undefined {
	return records.find((record) => record.message === message);
}

function readDurationMs(record: LogRecord | undefined): unknown {
	const details = record?.details;
	if (typeof details !== "object" || details === null || !("durationMs" in details)) {
		return undefined;
	}
	return (details as { durationMs?: unknown }).durationMs;
}

function asFetch(
	handler: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
	return handler as unknown as typeof globalThis.fetch;
}

function createMutableSettings(initial: Record<string, unknown>) {
	let current = initial;
	const listeners = new Set<(value: Record<string, unknown>) => void>();
	return {
		settings: {
			get: async () => current,
			onChange: (callback: (value: Record<string, unknown>) => void) => {
				listeners.add(callback);
				return () => {
					listeners.delete(callback);
				};
			},
		},
		set(value: Record<string, unknown>) {
			current = value;
			for (const listener of listeners) listener(current);
		},
	};
}

describe("openai-compatible plugin", () => {
	test("manifest matches the packaged tsukaima.plugin.json", async () => {
		const packaged = (await Bun.file(
			new URL("../tsukaima.plugin.json", import.meta.url),
		).json()) as unknown;
		expect(pluginManifestSchema.parse(packaged)).toEqual(openAiCompatibleManifest);
	});

	test("registers a provider that is only configured when all fields are present", async () => {
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({ apiKey: "test-key", baseUrl: "https://models.example/v1" }),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		expect(provider).toBeDefined();
		expect(await provider.isConfigured?.()).toBe(false);
	});

	test("builds a model port when configured and carries usage callbacks", async () => {
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					apiKey: "test-key",
					baseUrl: "https://models.example/v1",
					modelId: "chat-model",
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		expect(await provider.isConfigured?.()).toBe(true);
		const port = await provider.createPort();
		expect(port.providerId).toBe(OPENAI_COMPATIBLE_PROVIDER_ID);
		expect(port.modelId).toBe("chat-model");
	});

	test("migrates the legacy modelId setting into an enabled model", () => {
		const config = resolveOpenAiCompatibleConfig({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			modelId: "legacy-chat",
		});
		expect(config?.models).toEqual([
			expect.objectContaining({
				enabled: true,
				id: "legacy-chat",
				supportsTools: true,
			}),
		]);
		expect(config?.enabledModels.map((model) => model.id)).toEqual(["legacy-chat"]);
	});

	test("resolves legacy settings as the default profile and provider id", () => {
		const profiles = resolveOpenAiCompatibleProfiles({
			apiKey: "legacy-key",
			baseUrl: "https://legacy.example/v1",
			models: [{ enabled: true, id: "legacy-chat" }],
		});
		expect(profiles).toHaveLength(1);
		expect(profiles[0]).toMatchObject({
			apiKey: "legacy-key",
			id: "default",
			providerId: "openai-compatible",
		});
		expect(profiles[0]?.enabledModels.map((model) => model.id)).toEqual(["legacy-chat"]);
		expect(openAiCompatibleProviderIdForProfile("default")).toBe("openai-compatible");
		expect(openAiCompatibleProviderIdForProfile("secondary")).toBe("openai-compatible:secondary");
	});

	test("registers a distinct provider for every configured profile", async () => {
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					profileApiKeys: { default: "primary-key", secondary: "secondary-key" },
					profiles: [
						{
							baseUrl: "https://primary.example/v1",
							enabled: true,
							id: "default",
							models: [{ enabled: true, id: "primary-chat" }],
						},
						{
							baseUrl: "https://secondary.example/v1",
							enabled: true,
							id: "secondary",
							models: [{ enabled: true, id: "secondary-chat" }],
						},
					],
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);

		const primary = context.models.getProvider("openai-compatible") as
			| PluginModelProvider
			| undefined;
		const secondary = context.models.getProvider(
			openAiCompatibleProviderIdForProfile("secondary"),
		) as PluginModelProvider | undefined;
		expect(primary).toBeDefined();
		expect(secondary).toBeDefined();
		expect(await primary?.isConfigured?.()).toBe(true);
		expect(await secondary?.isConfigured?.()).toBe(true);
		expect((await primary?.listModels?.())?.map((model) => model.id)).toEqual(["primary-chat"]);
		expect((await secondary?.listModels?.())?.map((model) => model.id)).toEqual(["secondary-chat"]);
		const port = await secondary?.createPort();
		expect(port?.providerId).toBe("openai-compatible:secondary");
		expect(port?.modelId).toBe("secondary-chat");
	});

	test("skips an incomplete secondary profile without breaking the default profile", async () => {
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					profileApiKeys: { default: "primary-key" },
					profiles: [
						{
							baseUrl: "https://primary.example/v1",
							enabled: true,
							id: "default",
							models: [{ enabled: true, id: "primary-chat" }],
						},
						{
							baseUrl: "https://secondary.example/v1",
							enabled: true,
							id: "secondary",
							models: [{ enabled: true, id: "secondary-chat" }],
						},
						{
							baseUrl: "",
							enabled: true,
							id: "broken",
							models: [{ enabled: true, id: "broken-chat" }],
						},
					],
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);

		expect(context.models.listProviders().map((provider) => provider.id)).toEqual([
			"openai-compatible",
		]);
		const primary = context.models.getProvider("openai-compatible") as PluginModelProvider;
		expect(await primary.isConfigured?.()).toBe(true);
		expect(
			context.models.getProvider(openAiCompatibleProviderIdForProfile("secondary")),
		).toBeUndefined();
		expect(
			context.models.getProvider(openAiCompatibleProviderIdForProfile("broken")),
		).toBeUndefined();
	});

	test("syncs provider registrations when settings change", async () => {
		const controller = createMutableSettings({
			apiKey: "primary-key",
			baseUrl: "https://primary.example/v1",
			models: [{ enabled: true, id: "primary-chat" }],
		});
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: controller.settings,
		});
		await openAiCompatiblePlugin.prepare?.(context);
		expect(
			context.models.getProvider(openAiCompatibleProviderIdForProfile("secondary")),
		).toBeUndefined();

		controller.set({
			profileApiKeys: { default: "primary-key", secondary: "secondary-key" },
			profiles: [
				{
					baseUrl: "https://primary.example/v1",
					enabled: true,
					id: "default",
					models: [{ enabled: true, id: "primary-chat" }],
				},
				{
					baseUrl: "https://secondary.example/v1",
					enabled: true,
					id: "secondary",
					models: [{ enabled: true, id: "secondary-chat" }],
				},
			],
		});
		expect(await context.models.getProvider("openai-compatible")?.isConfigured?.()).toBe(true);
		expect(
			await context.models
				.getProvider(openAiCompatibleProviderIdForProfile("secondary"))
				?.isConfigured?.(),
		).toBe(true);

		controller.set({
			profileApiKeys: { default: "primary-key" },
			profiles: [
				{
					baseUrl: "https://primary.example/v1",
					enabled: true,
					id: "default",
					models: [{ enabled: true, id: "primary-chat" }],
				},
			],
		});
		expect(
			context.models.getProvider(openAiCompatibleProviderIdForProfile("secondary")),
		).toBeUndefined();
		expect(context.models.getProvider("openai-compatible")).toBeDefined();

		openAiCompatiblePlugin.teardown?.(context);
		expect(context.models.listProviders()).toHaveLength(0);
	});

	test("uses the selected profile's key for model discovery", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () => Response.json({ data: [{ id: "secondary-chat" }] })),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						profileApiKeys: {
							default: "primary-key",
							secondary: "secondary-key",
						},
						profiles: [
							{
								baseUrl: "https://primary.example/v1",
								enabled: true,
								id: "default",
								models: [{ enabled: true, id: "primary-chat" }],
							},
							{
								baseUrl: "https://secondary.example/v1",
								enabled: true,
								id: "secondary",
								models: [{ enabled: true, id: "secondary-chat" }],
							},
						],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.setup?.(context);
			const invokeRpc = (
				context.rpc as unknown as {
					invoke(method: string, input: unknown): Promise<unknown>;
				}
			).invoke.bind(context.rpc);
			const result = (await invokeRpc("models.discover", {
				profileId: "secondary",
			})) as { readonly models: readonly { readonly id: string }[] };
			expect(result.models.map((model) => model.id)).toEqual(["secondary-chat"]);
			expect(fetchSpy).toHaveBeenCalledWith("https://secondary.example/v1/models", {
				headers: {
					accept: "application/json",
					authorization: "Bearer secondary-key",
				},
				method: "GET",
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("publishes only enabled models with capability and modality metadata", async () => {
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					apiKey: "test-key",
					baseUrl: "https://models.example/v1",
					models: [
						{
							capabilities: ["coding"],
							contextWindow: 200_000,
							enabled: true,
							id: "reasoning-vision",
							maxOutputTokens: 16_384,
							supportsAudio: true,
							supportsImage: true,
							supportsReasoning: true,
							supportsTools: true,
						},
						{
							enabled: false,
							id: "disabled-model",
						},
					],
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		const models = await provider.listModels?.();
		expect(models).toEqual([
			expect.objectContaining({
				capabilities: expect.arrayContaining([
					"basic-chat",
					"tool-use",
					"reasoning",
					"vision",
					"audio-input",
					"coding",
				]),
				contextWindow: 200_000,
				id: "reasoning-vision",
				input: ["text", "image", "audio"],
				maxOutputTokens: 16_384,
				reasoning: expect.objectContaining({ default: "medium" }),
			}),
		]);
		expect((await provider.createPort()).modelId).toBe("reasoning-vision");
		expect(await context.models.listModels({ capability: "vision" })).toEqual([
			expect.objectContaining({ id: "reasoning-vision", providerId: "openai-compatible" }),
		]);
	});

	test("discovers model ids and infers capabilities from OpenAI-compatible metadata", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					{
						architecture: { input_modalities: ["text", "image", "audio"] },
						context_length: 200_000,
						id: "provider/omni-reasoner",
						max_completion_tokens: 16_384,
						name: "Omni Reasoner",
						supported_parameters: ["tools", "reasoning"],
					},
					{
						id: "small-chat",
					},
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1/",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});

		expect(fetch).toHaveBeenCalledWith("https://models.example/v1/models", {
			headers: {
				accept: "application/json",
				authorization: "Bearer test-key",
			},
			method: "GET",
		});
		expect(result.models).toHaveLength(2);
		expect(result.models[0]).toMatchObject({
			contextWindow: 200_000,
			enabled: false,
			id: "provider/omni-reasoner",
			maxOutputTokens: 16_384,
			name: "Omni Reasoner",
			supportsAudio: true,
			supportsImage: true,
			supportsReasoning: true,
			supportsTools: true,
		});
		expect(result.models[1]).toMatchObject({
			id: "small-chat",
			supportsAudio: false,
			supportsImage: false,
			supportsReasoning: false,
			supportsTools: true,
		});
	});

	test("discovers capabilities from modalities.input, display_name, reasoning, and tool_call", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					{
						display_name: "Free Mixed",
						id: "group/free-mixed",
						modalities: { input: ["text", "image", "audio", "video"], output: ["text"] },
						reasoning: true,
						reasoning_levels: ["high"],
						supported_parameters: ["tools", "tool_choice", "reasoning"],
						tool_call: true,
					},
					{
						id: "qwen3-plain",
						input_modalities: ["text"],
						reasoning: false,
						tool_call: false,
					},
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});

		expect(result.models[0]).toMatchObject({
			defaultReasoningLevel: "high",
			id: "group/free-mixed",
			name: "Free Mixed",
			reasoningLevels: ["high"],
			supportsAudio: true,
			supportsImage: true,
			supportsReasoning: true,
			supportsTools: true,
		});
		expect(result.models[1]).toMatchObject({
			id: "qwen3-plain",
			supportsAudio: false,
			supportsImage: false,
			supportsReasoning: false,
			supportsTools: false,
		});
	});

	test("logs model port construction without exposing the api key", async () => {
		const records: LogRecord[] = [];
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			logger: createRecordingLogger(records),
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					apiKey: "secret-key",
					baseUrl: "https://models.example/v1",
					modelId: "chat-model",
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		await provider.createPort();

		expect(records).toContainEqual({
			details: {
				baseUrl: "https://models.example/v1",
				defaultModelId: "chat-model",
				modelCount: 1,
				providerId: "openai-compatible",
			},
			level: "debug",
			message: "OpenAI-compatible model port created",
		});
		expect(JSON.stringify(records)).not.toContain("secret-key");
	});

	test("logs setup, settings refreshes, discovery, and teardown", async () => {
		const records: LogRecord[] = [];
		let refresh: (() => void) | undefined;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () => Response.json({ data: [{ id: "chat-model" }, { id: "embed-small" }] })),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				logger: createRecordingLogger(records),
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "secret-key",
						baseUrl: "https://models.example/v1",
						modelId: "chat-model",
					}),
					onChange: (callback) => {
						refresh = () => {
							callback({});
						};
						return () => {};
					},
				},
			});
			await openAiCompatiblePlugin.setup?.(context);
			expect(findRecord(records, "OpenAI-compatible settings refreshed")?.details).toEqual({
				baseUrl: "https://models.example/v1",
				configured: true,
				enabledModels: 1,
				profiles: 1,
			});
			refresh?.();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(
				records.filter((record) => record.message === "OpenAI-compatible settings refreshed"),
			).toHaveLength(2);

			const invokeRpc = (
				context.rpc as unknown as {
					invoke(method: string, input: unknown): Promise<unknown>;
				}
			).invoke.bind(context.rpc);
			const result = (await invokeRpc("models.discover", {})) as {
				readonly models: readonly unknown[];
			};
			expect(result.models).toHaveLength(2);
			expect(findRecord(records, "OpenAI-compatible model discovery started")?.details).toEqual({
				baseUrl: "https://models.example/v1",
			});
			const completed = findRecord(records, "OpenAI-compatible model discovery completed");
			expect(completed?.details).toMatchObject({
				baseUrl: "https://models.example/v1",
				discoveredCount: 2,
			});
			expect(typeof readDurationMs(completed)).toBe("number");
			expect(records).toContainEqual({
				details: undefined,
				level: "info",
				message: "OpenAI-compatible plugin ready",
			});

			openAiCompatiblePlugin.teardown?.(context);
			expect(records).toContainEqual({
				details: undefined,
				level: "info",
				message: "OpenAI-compatible plugin stopped",
			});
			expect(JSON.stringify(records)).not.toContain("secret-key");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("logs discovery trace and debug without logging the api key", async () => {
		const records: LogRecord[] = [];
		const fetch = mock(async () => Response.json({ data: [{ id: "first" }, { id: "second" }] }));
		await discoverOpenAiCompatibleModels({
			apiKey: "secret-key",
			baseUrl: "https://models.example/v1/",
			fetch: fetch as unknown as typeof globalThis.fetch,
			logger: createRecordingLogger(records),
		});

		expect(records.map((record) => record.level)).toEqual(["trace", "debug"]);
		expect(records[0]?.details).toEqual({ baseUrl: "https://models.example/v1" });
		expect(records[1]?.details).toMatchObject({
			baseUrl: "https://models.example/v1",
			discoveredCount: 2,
		});
		expect(typeof readDurationMs(records[1])).toBe("number");
		expect(JSON.stringify(records)).not.toContain("secret-key");
	});

	test("warns on discovery HTTP errors and invalid JSON without logging the api key", async () => {
		const httpRecords: LogRecord[] = [];
		await expect(
			discoverOpenAiCompatibleModels({
				apiKey: "secret-key",
				baseUrl: "https://models.example/v1",
				fetch: mock(
					async () => new Response("nope", { status: 401 }),
				) as unknown as typeof globalThis.fetch,
				logger: createRecordingLogger(httpRecords),
			}),
		).rejects.toThrow("Model discovery failed (401)");
		expect(httpRecords).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "OpenAI-compatible model discovery was rejected",
			}),
		);
		expect(JSON.stringify(httpRecords)).not.toContain("secret-key");

		const jsonRecords: LogRecord[] = [];
		await expect(
			discoverOpenAiCompatibleModels({
				apiKey: "secret-key",
				baseUrl: "https://models.example/v1",
				fetch: mock(
					async () => new Response("not json", { status: 200 }),
				) as unknown as typeof globalThis.fetch,
				logger: createRecordingLogger(jsonRecords),
			}),
		).rejects.toThrow("invalid JSON");
		expect(jsonRecords).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "OpenAI-compatible model discovery returned invalid JSON",
			}),
		);
		expect(JSON.stringify(jsonRecords)).not.toContain("secret-key");
	});

	test("logs embedding trace and debug and warns on rejected requests", async () => {
		const records: LogRecord[] = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () =>
				Response.json({ data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3] }] }),
			),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				logger: createRecordingLogger(records),
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "secret-key",
						baseUrl: "https://models.example/v1",
						models: [{ capabilities: ["embedding"], enabled: true, id: "embed-small" }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.embed === undefined) throw new Error("embed port missing");
			const result = await provider.embed({ texts: ["hello", "world"] });
			expect(result.vectors).toEqual([[0.1, 0.2], [0.3]]);

			expect(findRecord(records, "OpenAI-compatible embedding request")?.details).toEqual({
				modelId: "embed-small",
				providerId: "openai-compatible",
				textCount: 2,
				textPreviewLength: 10,
			});
			const completed = findRecord(records, "OpenAI-compatible embedding completed");
			expect(completed?.details).toMatchObject({
				count: 2,
				modelId: "embed-small",
				vectorCount: 2,
			});
			expect(typeof readDurationMs(completed)).toBe("number");
			expect(completed?.level).toBe("debug");
			expect(JSON.stringify(records)).not.toContain("secret-key");

			fetchSpy.mockImplementation(asFetch(async () => new Response("denied", { status: 403 })));
			await expect(provider.embed({ texts: ["hello"] })).rejects.toThrow(
				"Embedding request failed with 403",
			);
			expect(
				findRecord(records, "OpenAI-compatible embedding request rejected")?.details,
			).toMatchObject({ modelId: "embed-small", status: 403 });
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("logs transcription trace and debug and warns on rejected requests", async () => {
		const records: LogRecord[] = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () => Response.json({ language: "en", text: "hello there" })),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				logger: createRecordingLogger(records),
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "secret-key",
						baseUrl: "https://models.example/v1",
						models: [{ capabilities: ["audio.transcribe"], enabled: true, id: "whisper" }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.transcribeAudio === undefined) throw new Error("audio port missing");
			const result = await provider.transcribeAudio({
				audio: new Uint8Array([1, 2, 3, 4]),
				mimeType: "audio/wav",
			});
			expect(result.text).toBe("hello there");

			expect(findRecord(records, "OpenAI-compatible transcription request")?.details).toEqual({
				bytes: 4,
				mimeType: "audio/wav",
				modelId: "whisper",
				providerId: "openai-compatible",
			});
			const completed = findRecord(records, "OpenAI-compatible transcription completed");
			expect(completed?.details).toMatchObject({
				language: "en",
				modelId: "whisper",
				textChars: 11,
			});
			expect(typeof readDurationMs(completed)).toBe("number");
			expect(completed?.level).toBe("debug");
			expect(JSON.stringify(records)).not.toContain("secret-key");

			fetchSpy.mockImplementation(asFetch(async () => new Response("denied", { status: 429 })));
			await expect(provider.transcribeAudio({ audio: new Uint8Array([1]) })).rejects.toThrow(
				"Audio transcription failed with 429",
			);
			expect(
				findRecord(records, "OpenAI-compatible transcription request rejected")?.details,
			).toMatchObject({ modelId: "whisper", status: 429 });
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("serializes native video and audio blocks for a media-input model", async () => {
		const calls: { readonly body: unknown; readonly url: string }[] = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (input, init) => {
				calls.push({
					body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
					url: String(input),
				});
				return Response.json({
					choices: [{ message: { content: "a synthetic clip" } }],
				});
			}),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "secret-key",
						baseUrl: "https://models.example/v1",
						models: [
							{ enabled: true, id: "video-model", supportsVideoInput: true },
							{ enabled: true, id: "audio-model", supportsAudio: true },
						],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.complete === undefined) throw new Error("complete handler missing");

			const video = await provider.complete({
				messages: [
					{
						content: [
							{ text: "describe", type: "text" },
							{ data: "AQID", mimeType: "video/mp4", type: "video" },
						],
						role: "user",
					},
				],
				modelId: "video-model",
			});
			expect(video).toEqual({
				modelId: "video-model",
				providerId: "openai-compatible",
				text: "a synthetic clip",
			});
			expect(calls[0]?.url).toBe("https://models.example/v1/chat/completions");
			expect(calls[0]?.body).toMatchObject({
				messages: [
					{
						content: [
							{ text: "describe", type: "text" },
							{ type: "video_url", video_url: { url: "data:video/mp4;base64,AQID" } },
						],
						role: "user",
					},
				],
				model: "video-model",
			});

			await provider.complete({
				messages: [
					{
						content: [{ data: "BAUG", mimeType: "audio/mpeg", type: "audio" }],
						role: "user",
					},
				],
				modelId: "audio-model",
			});
			expect(calls[1]?.body).toMatchObject({
				messages: [
					{
						content: [{ input_audio: { data: "BAUG", format: "mp3" }, type: "input_audio" }],
					},
				],
				model: "audio-model",
			});

			fetchSpy.mockImplementation(asFetch(async () => new Response("denied", { status: 415 })));
			await expect(
				provider.complete({
					messages: [
						{
							content: [{ data: "AQID", mimeType: "video/mp4", type: "video" }],
							role: "user",
						},
					],
					modelId: "video-model",
				}),
			).rejects.toThrow("Media completion failed with 415");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("generates images through the JSON generations endpoint", async () => {
		const calls: { readonly init?: RequestInit; readonly url: string }[] = [];
		const encoded = Buffer.from([1, 2, 3]).toString("base64");
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (input, init) => {
				calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
				return Response.json({
					data: [
						{ b64_json: encoded, revised_prompt: "synthetic revised" },
						{ url: "https://cdn.example/synthetic.png" },
					],
				});
			}),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [
							{
								enabled: true,
								id: "image-1",
								supportsImageGeneration: true,
								supportsReasoning: false,
								supportsSidechat: false,
								supportsTools: false,
							},
						],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.generateImage === undefined) throw new Error("image port missing");
			const controller = new AbortController();
			const result = await provider.generateImage({
				count: 2,
				prompt: "synthetic prompt",
				signal: controller.signal,
				size: "512x512",
			});

			expect(result.providerId).toBe(OPENAI_COMPATIBLE_PROVIDER_ID);
			expect(result.modelId).toBe("image-1");
			expect(result.images).toEqual([
				{
					bytes: new Uint8Array([1, 2, 3]),
					mimeType: "image/png",
					revisedPrompt: "synthetic revised",
				},
				{ mimeType: "image/png", url: "https://cdn.example/synthetic.png" },
			]);
			expect(calls).toHaveLength(1);
			expect(calls[0]?.url).toBe("https://models.example/v1/images/generations");
			expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
				model: "image-1",
				n: 2,
				prompt: "synthetic prompt",
				response_format: "b64_json",
				size: "512x512",
			});
			expect(calls[0]?.init?.signal).toBe(controller.signal);
			expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer test-key");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("edits images through the multipart edits endpoint", async () => {
		const calls: { readonly init?: RequestInit; readonly url: string }[] = [];
		const encoded = Buffer.from([4, 5, 6]).toString("base64");
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (input, init) => {
				calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
				return Response.json({ data: [{ b64_json: encoded }] });
			}),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [
							{
								capabilities: ["image.edit"],
								enabled: true,
								id: "image-edit-1",
								supportsImageGeneration: true,
								supportsReasoning: false,
								supportsSidechat: false,
								supportsTools: false,
							},
						],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.generateImage === undefined) throw new Error("image port missing");
			const controller = new AbortController();
			const firstReference = new Uint8Array([9, 8, 7]);
			const secondReference = new Uint8Array([6, 5, 4]);
			const result = await provider.generateImage({
				count: 1,
				prompt: "synthetic edit",
				referenceImages: [
					{ bytes: firstReference, mimeType: "image/png" },
					{ bytes: secondReference, mimeType: "image/jpeg" },
				],
				signal: controller.signal,
				size: "1024x1024",
			});

			expect(result).toEqual({
				images: [{ bytes: new Uint8Array([4, 5, 6]), mimeType: "image/png" }],
				modelId: "image-edit-1",
				providerId: OPENAI_COMPATIBLE_PROVIDER_ID,
			});
			expect(calls).toHaveLength(1);
			expect(calls[0]?.url).toBe("https://models.example/v1/images/edits");
			const form = calls[0]?.init?.body;
			if (!(form instanceof FormData)) throw new Error("expected a FormData body");
			expect(form.get("model")).toBe("image-edit-1");
			expect(form.get("prompt")).toBe("synthetic edit");
			expect(form.get("n")).toBe("1");
			expect(form.get("size")).toBe("1024x1024");
			expect(form.get("response_format")).toBe("b64_json");
			const images = form.getAll("image");
			expect(images).toHaveLength(2);
			const [firstImage, secondImage] = images;
			if (!(firstImage instanceof Blob) || !(secondImage instanceof Blob)) {
				throw new Error("expected image blobs");
			}
			expect(firstImage.type).toBe("image/png");
			expect(secondImage.type).toBe("image/jpeg");
			expect(new Uint8Array(await firstImage.arrayBuffer())).toEqual(firstReference);
			expect(new Uint8Array(await secondImage.arrayBuffer())).toEqual(secondReference);
			expect(calls[0]?.init?.signal).toBe(controller.signal);
			expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer test-key");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("rejects image requests when no image-generation model is enabled", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () => Response.json({ data: [] })),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [{ enabled: true, id: "chat-1" }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.generateImage === undefined) throw new Error("image port missing");
			await expect(provider.generateImage({ prompt: "synthetic prompt" })).rejects.toThrow(
				"No enabled image-generation model is configured",
			);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("submits and polls a video job until it completes with a URL", async () => {
		const calls: { readonly init?: RequestInit; readonly url: string }[] = [];
		let pollCount = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (input, init) => {
				calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
				if (init?.method === "POST") {
					return Response.json({ id: "video-job-1", status: "queued" });
				}
				pollCount += 1;
				if (pollCount === 1) return Response.json({ progress: 25, status: "queued" });
				if (pollCount === 2) return Response.json({ progress: 80, status: "in_progress" });
				return Response.json({
					mime_type: "video/mp4",
					status: "completed",
					url: "https://cdn.example/synthetic.mp4",
				});
			}),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [
							{
								enabled: true,
								id: "video-1",
								supportsSidechat: false,
								supportsTools: false,
								supportsVideoGeneration: true,
							},
						],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.submitVideoJob === undefined || provider.pollVideoJob === undefined) {
				throw new Error("video port missing");
			}
			const controller = new AbortController();
			const handle = await provider.submitVideoJob({
				aspectRatio: "16:9",
				durationSeconds: 4,
				modelId: "video-1",
				prompt: "synthetic prompt",
				resolution: "1280x720",
				seed: 7,
				signal: controller.signal,
			});

			expect(handle).toEqual({
				jobId: "video-job-1",
				modelId: "video-1",
				pollAfterMs: 3_000,
				providerId: OPENAI_COMPATIBLE_PROVIDER_ID,
			});
			expect(calls[0]?.url).toBe("https://models.example/v1/videos");
			expect(calls[0]?.init?.method).toBe("POST");
			expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
				aspect_ratio: "16:9",
				model: "video-1",
				prompt: "synthetic prompt",
				resolution: "1280x720",
				seconds: 4,
				seed: 7,
			});
			expect(calls[0]?.init?.signal).toBe(controller.signal);
			expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer test-key");

			expect(await provider.pollVideoJob(handle, controller.signal)).toEqual({
				pollAfterMs: 3_000,
				progress: 25,
				status: "queued",
			});
			expect(await provider.pollVideoJob(handle, controller.signal)).toEqual({
				pollAfterMs: 3_000,
				progress: 80,
				status: "running",
			});
			expect(await provider.pollVideoJob(handle, controller.signal)).toEqual({
				status: "succeeded",
				video: { mimeType: "video/mp4", url: "https://cdn.example/synthetic.mp4" },
			});
			expect(calls[1]?.url).toBe("https://models.example/v1/videos/video-job-1");
			expect(calls[1]?.init?.method).toBe("GET");
			expect(calls[1]?.init?.signal).toBe(controller.signal);
			expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe("Bearer test-key");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("maps a completed video job with inline base64 bytes", async () => {
		const encoded = Buffer.from([7, 8, 9]).toString("base64");
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (_input, init) =>
				init?.method === "POST"
					? Response.json({ id: "video-job-b64" })
					: Response.json({
							b64_json: encoded,
							mime_type: "video/webm",
							status: "succeeded",
						}),
			),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [{ enabled: true, id: "video-1", supportsVideoGeneration: true }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.submitVideoJob === undefined || provider.pollVideoJob === undefined) {
				throw new Error("video port missing");
			}
			const handle = await provider.submitVideoJob({ prompt: "synthetic prompt" });
			expect(handle.modelId).toBe("video-1");
			expect(await provider.pollVideoJob(handle)).toEqual({
				status: "succeeded",
				video: { bytes: new Uint8Array([7, 8, 9]), mimeType: "video/webm" },
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("maps failed and cancelled video jobs", async () => {
		let pollCount = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async (_input, init) => {
				if (init?.method === "POST") return Response.json({ id: "video-job-failed" });
				pollCount += 1;
				return pollCount === 1
					? Response.json({ error: { message: "synthetic failure" }, status: "failed" })
					: Response.json({ status: "cancelled" });
			}),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [{ enabled: true, id: "video-1", supportsVideoGeneration: true }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.submitVideoJob === undefined || provider.pollVideoJob === undefined) {
				throw new Error("video port missing");
			}
			const handle = await provider.submitVideoJob({ prompt: "synthetic prompt" });
			expect(await provider.pollVideoJob(handle)).toEqual({
				error: "synthetic failure",
				status: "failed",
			});
			expect(await provider.pollVideoJob(handle)).toEqual({
				error: "Video generation failed",
				status: "failed",
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("rejects video requests when no video model is enabled", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asFetch(async () => Response.json({ id: "unused" })),
		);
		try {
			const context = createPluginContext({
				grantedPermissions: ["model.call", "settings"],
				manifest: openAiCompatibleManifest,
				pluginId: "openai-compatible",
				settings: {
					get: async () => ({
						apiKey: "test-key",
						baseUrl: "https://models.example/v1",
						models: [{ enabled: true, id: "chat-1" }],
					}),
					onChange: () => () => {},
				},
			});
			await openAiCompatiblePlugin.prepare?.(context);
			const provider = context.models.getProvider(
				OPENAI_COMPATIBLE_PROVIDER_ID,
			) as PluginModelProvider;
			if (provider.submitVideoJob === undefined) throw new Error("video port missing");
			await expect(provider.submitVideoJob({ prompt: "synthetic prompt" })).rejects.toThrow(
				"No enabled video-generation model is configured",
			);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("maps video flags to capabilities and output modalities", () => {
		const config = resolveOpenAiCompatibleConfig({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			models: [
				{
					enabled: true,
					id: "video-1",
					supportsImage: true,
					supportsReasoning: false,
					supportsSidechat: false,
					supportsTools: false,
					supportsVideoGeneration: true,
				},
				{
					capabilities: ["video.image2video"],
					enabled: true,
					id: "video-2",
					supportsReasoning: false,
					supportsSidechat: false,
					supportsTools: false,
				},
			],
		});
		const first = config?.models[0];
		const second = config?.models[1];
		if (first === undefined || second === undefined) throw new Error("model missing");
		expect(modelCapabilities(first)).toEqual(
			expect.arrayContaining(["video.generate", "video.image2video"]),
		);
		expect(modelOutputModalities(first)).toEqual(["video"]);
		expect(modelCapabilities(second)).toContain("video.image2video");
		expect(modelOutputModalities(second)).toEqual(["video"]);
	});

	test("maps model flags to the shared plugin catalog vocabulary", () => {
		const first = resolveOpenAiCompatibleConfig({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			models: [
				{
					capabilities: ["coding", "structured-output"],
					enabled: true,
					id: "first",
					supportsImage: true,
					supportsReasoning: true,
					supportsTools: true,
				},
			],
		})?.models[0];
		if (first === undefined) throw new Error("model missing");
		expect(modelCapabilities(first)).toEqual(
			expect.arrayContaining([
				"basic-chat",
				"tool-use",
				"reasoning",
				"vision",
				"image-input",
				"coding",
				"structured-output",
			]),
		);
		expect(modelCapabilities(first)).toContain("chat.sidechat");
		expect(modelInputModalities(first)).toEqual(["text", "image"]);
		expect(toPluginModelDescriptor(first).reasoning).toEqual({
			default: "medium",
			levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
		});
	});

	test("lets the model opt out of the sidechat capability", () => {
		const config = resolveOpenAiCompatibleConfig({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			models: [{ enabled: true, id: "slow", supportsSidechat: false }],
		});
		const model = config?.models[0];
		if (model === undefined) throw new Error("model missing");
		expect(model.supportsSidechat).toBe(false);
		expect(modelCapabilities(model)).not.toContain("chat.sidechat");
	});
});

describe("openai-compatible upstream capability inference", () => {
	test("reads Magpie-style type, api, vendor, pricing, and thinkingLevelMap metadata", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					{
						api: "openai-responses",
						contextWindow: 400_000,
						id: "vendor/gemini-4-pro",
						input: ["text", "image", "video"],
						maxTokens: 65_536,
						name: "Gemini 4 Pro",
						owned_by: "vendor",
						pricing: { completion: "0", prompt: "0" },
						reasoning: true,
						reasoning_levels: ["low", "medium", "high"],
						thinkingLevelMap: { high: "xhigh", minimal: null },
						type: "chat",
					},
					{ id: "vendor/embed-3", type: "embedding" },
					{ id: "vendor/decision-1", type: "classifier" },
					{ id: "vendor/tts-1", output: ["audio"], type: "audio" },
					{ id: "vendor/kling-2", type: "video" },
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		const byId = new Map(result.models.map((model) => [model.id, model]));

		expect(byId.get("vendor/gemini-4-pro")).toMatchObject({
			apiMode: "openai-responses",
			contextWindow: 400_000,
			free: true,
			maxOutputTokens: 65_536,
			modelType: "chat",
			reasoningLevels: ["low", "medium", "high"],
			supportsImage: true,
			supportsReasoning: true,
			supportsVideoInput: true,
			thinkingLevelMap: { high: "xhigh", minimal: null },
			vendor: "vendor",
		});
		expect(modelCapabilities(byId.get("vendor/embed-3")!)).toContain("embedding");
		expect(modelCapabilities(byId.get("vendor/embed-3")!)).not.toContain("basic-chat");
		expect(modelCapabilities(byId.get("vendor/decision-1")!)).toContain("decision.choice");
		expect(modelCapabilities(byId.get("vendor/tts-1")!)).toContain("audio.tts");
		expect(modelCapabilities(byId.get("vendor/kling-2")!)).toContain("video.generate");
		expect(modelOutputModalities(byId.get("vendor/kling-2")!)).toEqual(["video"]);
	});

	test("infers capabilities for modern families without upstream metadata", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					{ id: "gemini-4-flash" },
					{ id: "claude-opus-4-5" },
					{ id: "deepseek-v4" },
					{ id: "qwen4-max" },
					{ id: "minimax-m4" },
					{ id: "hunyuan-video" },
					{ id: "whisper-large-v3" },
					{ id: "text-embedding-3-large" },
					{ id: "jev-latest" },
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		const byId = new Map(result.models.map((model) => [model.id, model]));

		expect(byId.get("gemini-4-flash")).toMatchObject({
			supportsImage: true,
			supportsReasoning: true,
			supportsTools: true,
		});
		expect(byId.get("claude-opus-4-5")).toMatchObject({
			supportsImage: true,
			supportsReasoning: true,
		});
		expect(byId.get("deepseek-v4")?.supportsReasoning).toBe(true);
		expect(byId.get("qwen4-max")?.supportsReasoning).toBe(true);
		expect(byId.get("minimax-m4")?.modelType).toBe("chat");
		expect(byId.get("hunyuan-video")?.modelType).toBe("video");
		expect(byId.get("whisper-large-v3")?.supportsTranscribe).toBe(true);
		expect(byId.get("text-embedding-3-large")?.modelType).toBe("embedding");
		expect(byId.get("jev-latest")?.modelType).toBe("classifier");
	});

	test("reads OpenRouter-style architecture.modality and context_length", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					{
						architecture: { modality: "text+image->text" },
						context_length: 1_000_000,
						id: "openrouter/omni",
						top_provider: { max_completion_tokens: 32_000 },
					},
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		expect(result.models[0]).toMatchObject({
			contextWindow: 1_000_000,
			maxOutputTokens: 32_000,
			supportsImage: true,
		});
	});

	test("probes embedding models the model list omits, including provider-prefixed ids", async () => {
		const requested: string[] = [];
		const fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/models")) {
				return Response.json({ data: [{ id: "vendor/chat-1", owned_by: "vendor" }] });
			}
			const body = JSON.parse(String(init?.body)) as { readonly model: string };
			requested.push(body.model);
			// A gateway that routes by prefix only serves `<owner>/<id>`.
			return body.model === "vendor/gemini-embedding-001"
				? Response.json({ data: [{ embedding: [0.1, 0.2] }] })
				: new Response("not found", { status: 404 });
		});
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			embeddingCandidates: ["gemini-embedding-001"],
			fetch: fetch as unknown as typeof globalThis.fetch,
			probeEmbeddings: true,
		});
		const byId = new Map(result.models.map((model) => [model.id, model]));

		expect(requested).toContain("gemini-embedding-001");
		expect(requested).toContain("vendor/gemini-embedding-001");
		expect(byId.has("gemini-embedding-001")).toBe(false);
		const embedding = byId.get("vendor/gemini-embedding-001");
		expect(embedding).toMatchObject({ enabled: false, modelType: "embedding" });
		expect(modelCapabilities(embedding!)).toContain("embedding");
		// An embedding model must never be offered as a conversation model.
		expect(modelCapabilities(embedding!)).not.toContain("basic-chat");
	});

	test("does not probe embeddings unless asked, so one mock list stays one request", async () => {
		const fetch = mock(async () => Response.json({ data: [{ id: "small-chat" }] }));
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});

		expect(fetch).toHaveBeenCalledTimes(1);
		expect(result.models.map((model) => model.id)).toEqual(["small-chat"]);
	});

	test("ignores an embeddings endpoint that answers 200 without a vector", async () => {
		const fetch = mock(async (input: string | URL | Request) =>
			String(input).endsWith("/models")
				? Response.json({ data: [{ id: "vendor/chat-1", owned_by: "vendor" }] })
				: Response.json({ error: { message: "no such model" } }),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			embeddingCandidates: ["gemini-embedding-001"],
			fetch: fetch as unknown as typeof globalThis.fetch,
			probeEmbeddings: true,
		});

		expect(result.models.map((model) => model.id)).toEqual(["vendor/chat-1"]);
	});

	test("honors explicit upstream generation flags over id inference", async () => {
		const fetch = mock(async () =>
			Response.json({
				data: [
					// An id that looks like an image model but the gateway says it cannot draw.
					{ id: "vendor/dall-e-proxy", supports_image_generation: false },
					// An id with no generation keyword that the gateway says can draw video.
					{ id: "vendor/plain-1", supports_video_generation: true },
				],
			}),
		);
		const result = await discoverOpenAiCompatibleModels({
			apiKey: "test-key",
			baseUrl: "https://models.example/v1",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		const byId = new Map(result.models.map((model) => [model.id, model]));

		expect(byId.get("vendor/dall-e-proxy")?.supportsImageGeneration).toBe(false);
		expect(modelCapabilities(byId.get("vendor/dall-e-proxy")!)).not.toContain("image.generate");
		expect(byId.get("vendor/plain-1")?.supportsVideoGeneration).toBe(true);
		expect(modelCapabilities(byId.get("vendor/plain-1")!)).toContain("video.generate");
	});
});

describe("strict upstream model sync", () => {
	test("removes models the upstream list no longer returns", () => {
		const existing = [
			createOpenAiCompatibleModel("kept", { enabled: true }),
			createOpenAiCompatibleModel("deleted-upstream", { enabled: true }),
		];
		const discovered = [
			createOpenAiCompatibleModel("kept", { contextWindow: 400_000 }),
			createOpenAiCompatibleModel("brand-new", {}),
		];
		const synced = syncOpenAiCompatibleModels(existing, discovered);

		expect(synced.models.map((model) => model.id)).toEqual(["kept", "brand-new"]);
		expect(synced).toMatchObject({ addedCount: 1, removedCount: 1, updatedCount: 1 });
	});

	test("preserves user runtime edits while refreshing upstream metadata", () => {
		const existing = [
			createOpenAiCompatibleModel("kept", {
				capabilities: ["coding"],
				enabled: true,
				requestTimeoutMs: 30_000,
				stop: ["END"],
				temperature: 0.2,
				topP: 0.9,
			}),
		];
		const discovered = [
			createOpenAiCompatibleModel("kept", {
				contextWindow: 1_000_000,
				maxOutputTokens: 65_536,
				name: "Renamed Upstream",
				supportsImage: true,
				supportsReasoning: true,
				vendor: "vendor",
			}),
		];
		const synced = syncOpenAiCompatibleModels(existing, discovered);

		expect(synced.models[0]).toMatchObject({
			capabilities: ["coding"],
			contextWindow: 1_000_000,
			enabled: true,
			maxOutputTokens: 65_536,
			name: "Renamed Upstream",
			requestTimeoutMs: 30_000,
			stop: ["END"],
			supportsImage: true,
			supportsReasoning: true,
			temperature: 0.2,
			topP: 0.9,
			vendor: "vendor",
		});
	});

	test("counts an upstream change but leaves an already-matching model alone", () => {
		const models = [
			createOpenAiCompatibleModel("changed", { enabled: true }),
			createOpenAiCompatibleModel("same", { contextWindow: 400_000, enabled: true }),
		];
		const synced = syncOpenAiCompatibleModels(models, [
			createOpenAiCompatibleModel("changed", { contextWindow: 400_000 }),
			createOpenAiCompatibleModel("same", { contextWindow: 400_000 }),
		]);
		expect(synced).toMatchObject({ addedCount: 0, removedCount: 0, updatedCount: 1 });
		expect(synced.models[0]).toMatchObject({ contextWindow: 400_000, enabled: true });
		expect(synced.models[1]).toMatchObject({ contextWindow: 400_000, enabled: true });
	});
});

describe("openai-compatible decision models", () => {
	test("uses the System One endpoint for classifier models", async () => {
		const fetch = mock(async () =>
			Response.json({
				answers: {
					routing: { choice: "b", confidence: 0.8, type: "choice" },
				},
			}),
		);
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					apiKey: "test-key",
					baseUrl: "https://models.example/v1",
					models: [
						{
							classifierApi: "typesafe-system-one",
							enabled: true,
							id: "decision-1",
							modelType: "classifier",
						},
					],
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		const globalFetch = globalThis.fetch;
		globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
		try {
			const result = await provider.decideChoice!({
				context: "pick one",
				instructions: "route",
				options: { a: "first", b: "second" },
			});
			expect(result).toMatchObject({ choice: "b", confidence: 0.8, modelId: "decision-1" });
			expect(fetch).toHaveBeenCalledWith(
				"https://models.example/v1/systemone",
				expect.objectContaining({ method: "POST" }),
			);
		} finally {
			globalThis.fetch = globalFetch;
		}
	});

	test("falls back to a chat completion when the System One endpoint is unavailable", async () => {
		const fetch = mock()
			.mockImplementationOnce(async () => new Response("not found", { status: 404 }))
			.mockImplementationOnce(async () =>
				Response.json({
					choices: [
						{
							message: {
								content: '{"choice":"a","confidence":0.6,"reason":"clear"}',
							},
						},
					],
				}),
			);
		const context = createPluginContext({
			grantedPermissions: ["model.call", "settings"],
			manifest: openAiCompatibleManifest,
			pluginId: "openai-compatible",
			settings: {
				get: async () => ({
					apiKey: "test-key",
					baseUrl: "https://models.example/v1",
					models: [
						{
							classifierApi: "typesafe-system-one",
							enabled: true,
							id: "decision-1",
							modelType: "classifier",
						},
					],
				}),
				onChange: () => () => {},
			},
		});
		await openAiCompatiblePlugin.prepare?.(context);
		const provider = context.models.getProvider(
			OPENAI_COMPATIBLE_PROVIDER_ID,
		) as PluginModelProvider;
		const globalFetch = globalThis.fetch;
		globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
		try {
			const result = await provider.decideChoice!({
				context: "pick one",
				instructions: "route",
				options: { a: "first", b: "second" },
			});
			expect(result).toMatchObject({
				choice: "a",
				confidence: 0.6,
				reason: "clear",
				modelId: "decision-1",
			});
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			globalThis.fetch = globalFetch;
		}
	});

	test("resolves the effective wire dialect per model", () => {
		const inherit = createOpenAiCompatibleModel("a", {});
		const override = createOpenAiCompatibleModel("b", { apiMode: "openai-responses" });
		expect(resolveModelApiMode(inherit, "openai-completions")).toBe("openai-completions");
		expect(resolveModelApiMode(override, "openai-completions")).toBe("openai-responses");
		expect(resolveModelApiMode(inherit, undefined)).toBe("inherit");
		expect(toPluginModelDescriptor(override).api).toBe("openai-responses");
		expect(toPluginModelDescriptor(inherit).api).toBeUndefined();
	});
});
