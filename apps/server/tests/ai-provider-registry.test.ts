import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLog, meta, migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logging.ts";
import {
	AiProviderDiscoveryError,
	discoverAiProviderModels,
} from "../src/services/ai-provider-discovery.ts";
import {
	AI_PROVIDERS_META_KEY,
	AiProviderKeyEndpointMismatchError,
	AiProviderRegistry,
} from "../src/services/ai-provider-registry.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
});

async function makeTempDatabase(prefix: string) {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	directories.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	return { db, dir };
}

function asFetch(
	fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
	return Object.assign(fn, { preconnect: () => {} }) as typeof globalThis.fetch;
}

describe("AiProviderRegistry", () => {
	test("handles CRUD, secret masking, key preservation/clearing, and env fallbacks", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-crud-");
		try {
			const registry = new AiProviderRegistry({
				database: () => db,
				env: {
					ANTHROPIC_API_KEY: "env-anthropic-key",
					GEMINI_API_KEY: "env-gemini-key",
					OPENAI_API_KEY: "env-openai-key",
				},
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await registry.start();

			// Create an openai-compatible profile with stored key.
			const created = await registry.upsert({
				apiKey: "stored-secret-key",
				profile: {
					apiMode: "openai-completions",
					baseUrl: "https://gateway.example/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [
						{ enabled: true, id: "chat-a" },
						{ enabled: false, id: "chat-b" },
					],
					name: "Primary Gateway",
				},
			});
			expect(created).toMatchObject({
				apiKeySource: "stored",
				apiMode: "openai-completions",
				baseUrl: "https://gateway.example/v1",
				configured: true,
				enabled: true,
				enabledModelCount: 1,
				hasApiKey: true,
				id: "default",
				kind: "openai-compatible",
				name: "Primary Gateway",
				providerId: "openai-compatible",
			});
			expect(JSON.stringify(registry.list())).not.toContain("stored-secret-key");

			// Updating profile without apiKey preserves stored key.
			const updated = await registry.upsert({
				profile: {
					apiMode: "openai-responses",
					baseUrl: "https://gateway.example/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [
						{ enabled: true, id: "chat-a" },
						{ enabled: true, id: "chat-b" },
					],
					name: "Primary Gateway",
				},
			});
			expect(updated.hasApiKey).toBe(true);
			expect(updated.apiKeySource).toBe("stored");
			expect(updated.enabledModelCount).toBe(2);

			// Native openai "default" profile falls back to OPENAI_API_KEY when no stored key is set.
			const openaiEnv = await registry.upsert({
				profile: {
					apiMode: "inherit",
					enabled: true,
					id: "default",
					kind: "openai",
					models: [{ enabled: true, id: "gpt-4o" }],
				},
			});
			expect(openaiEnv.providerId).toBe("openai");
			expect(openaiEnv.hasApiKey).toBe(true);
			expect(openaiEnv.apiKeySource).toBe("env");
			expect(openaiEnv.configured).toBe(true);
			expect(JSON.stringify(registry.list())).not.toContain("env-openai-key");

			// Storing a key then clearing it with null falls back to env again.
			await registry.upsert({
				apiKey: "override-openai-key",
				profile: {
					apiMode: "inherit",
					enabled: true,
					id: "default",
					kind: "openai",
					models: [{ enabled: true, id: "gpt-4o" }],
				},
			});
			expect(registry.list().find((entry) => entry.providerId === "openai")?.apiKeySource).toBe(
				"stored",
			);
			await registry.upsert({
				apiKey: null,
				profile: {
					apiMode: "inherit",
					enabled: true,
					id: "default",
					kind: "openai",
					models: [{ enabled: true, id: "gpt-4o" }],
				},
			});
			expect(registry.list().find((entry) => entry.providerId === "openai")?.apiKeySource).toBe(
				"env",
			);

			// Delete by providerId removes only that provider.
			const removed = await registry.delete({ id: "openai" });
			expect(removed).toEqual({ deleted: true, id: "openai" });
			expect(registry.list().map((entry) => entry.providerId)).toEqual(["openai-compatible"]);
			expect(await registry.delete({ id: "missing-provider" })).toEqual({
				deleted: false,
				id: "missing-provider",
			});

			registry.stop();
		} finally {
			db.$client.close();
		}
	});

	test("synthesizes openai-compatible default fallback from TSUKAIMA_OPENAI_* env vars", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-env-");
		try {
			const registry = new AiProviderRegistry({
				database: () => db,
				env: {
					TSUKAIMA_OPENAI_API_KEY: "env-compat-secret",
					TSUKAIMA_OPENAI_BASE_URL: "https://env-gateway.example/v1",
					TSUKAIMA_OPENAI_MODEL: "env-chat-1",
				},
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await registry.start();
			const profiles = registry.list();
			expect(profiles).toHaveLength(1);
			expect(profiles[0]).toMatchObject({
				apiKeySource: "env",
				baseUrl: "https://env-gateway.example/v1",
				configured: true,
				enabledModelCount: 1,
				hasApiKey: true,
				id: "default",
				kind: "openai-compatible",
				providerId: "openai-compatible",
			});
			expect(JSON.stringify(profiles)).not.toContain("env-compat-secret");
			const resolved = await registry.resolveAdapter({
				modelId: "env-chat-1",
				providerId: "openai-compatible",
			});
			expect(resolved?.modelId).toBe("env-chat-1");
			registry.stop();
		} finally {
			db.$client.close();
		}
	});

	test("performs automatic one-time migration from legacy plugin-config:openai-compatible", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-migrate-");
		try {
			await db.insert(meta).values([
				{
					key: "plugin-config:openai-compatible",
					value: JSON.stringify({
						apiKey: "legacy-default-key",
						apiMode: "openai-completions",
						baseUrl: "https://legacy-primary.example/v1",
						modelId: "legacy-chat",
						profileApiKeys: {
							default: "legacy-default-key",
							secondary: "legacy-secondary-key",
						},
						profiles: [
							{
								apiMode: "openai-responses",
								baseUrl: "https://legacy-secondary.example/v1",
								enabled: true,
								id: "secondary",
								models: [{ enabled: true, id: "secondary-chat" }],
								name: "Secondary",
							},
						],
					}),
				},
				{ key: "plugin-enabled:openai-compatible", value: "true" },
			]);

			const first = new AiProviderRegistry({
				database: () => db,
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await first.start();
			const profiles = first.list();
			expect(profiles.map((entry) => entry.providerId)).toEqual([
				"openai-compatible",
				"openai-compatible:secondary",
			]);
			expect(profiles[0]).toMatchObject({
				apiKeySource: "stored",
				baseUrl: "https://legacy-primary.example/v1",
				configured: true,
				enabled: true,
				enabledModelCount: 1,
				id: "default",
				kind: "openai-compatible",
			});
			expect(profiles[0]?.models[0]?.id).toBe("legacy-chat");
			expect(profiles[1]).toMatchObject({
				apiKeySource: "stored",
				apiMode: "openai-responses",
				baseUrl: "https://legacy-secondary.example/v1",
				configured: true,
				enabled: true,
				id: "secondary",
				kind: "openai-compatible",
				name: "Secondary",
			});

			// Verify persisted under ai-providers:config so subsequent starts do not re-migrate.
			const persistedRow = await db
				.select()
				.from(meta)
				.where(eq(meta.key, AI_PROVIDERS_META_KEY))
				.limit(1);
			expect(persistedRow[0]?.value).toBeDefined();

			// Modify via upsert (supplying a key because baseUrl changes; GAP-24 refuses reusing the old key)
			// and ensure restart reads ai-providers:config rather than legacy key.
			await first.upsert({
				apiKey: "updated-primary-key",
				profile: {
					apiMode: "inherit",
					baseUrl: "https://updated-primary.example/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [{ enabled: true, id: "new-chat" }],
				},
			});
			first.stop();

			const second = new AiProviderRegistry({
				database: () => db,
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await second.start();
			expect(second.list().find((entry) => entry.providerId === "openai-compatible")?.baseUrl).toBe(
				"https://updated-primary.example/v1",
			);
			second.stop();
		} finally {
			db.$client.close();
		}
	});

	test("resolves TanStack AI AnyTextAdapters for all 4 provider kinds", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-adapters-");
		try {
			const registry = new AiProviderRegistry({
				database: () => db,
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await registry.start();

			await registry.upsert({
				apiKey: "k-openai",
				profile: {
					apiMode: "openai-completions",
					enabled: true,
					id: "default",
					kind: "openai",
					models: [{ enabled: true, id: "gpt-4o", supportsImage: true, supportsTools: true }],
				},
			});
			await registry.upsert({
				apiKey: "k-compat",
				profile: {
					apiMode: "openai-responses",
					baseUrl: "https://compat.example/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [
						{
							enabled: true,
							id: "deepseek-reasoner",
							supportsReasoning: true,
							supportsTools: true,
						},
					],
				},
			});
			await registry.upsert({
				apiKey: "k-anthropic",
				profile: {
					apiMode: "inherit",
					enabled: true,
					id: "default",
					kind: "anthropic",
					models: [{ enabled: true, id: "claude-sonnet-4-5", supportsImage: true }],
				},
			});
			await registry.upsert({
				apiKey: "k-gemini",
				profile: {
					apiMode: "inherit",
					enabled: true,
					id: "default",
					kind: "gemini",
					models: [{ enabled: true, id: "gemini-2.5-flash", supportsReasoning: true }],
				},
			});

			const openaiAdapter = await registry.resolveAdapter({
				modelId: "gpt-4o",
				providerId: "openai",
			});
			const compatAdapter = await registry.resolveAdapter({
				modelId: "deepseek-reasoner",
				providerId: "openai-compatible",
			});
			const anthropicAdapter = await registry.resolveAdapter({
				modelId: "claude-sonnet-4-5",
				providerId: "anthropic",
			});
			const geminiAdapter = await registry.resolveAdapter({
				modelId: "gemini-2.5-flash",
				providerId: "gemini",
			});

			expect(openaiAdapter?.adapter.model).toBe("gpt-4o");
			expect(openaiAdapter?.adapter.inputModalities).toEqual(["text", "image"]);
			expect(compatAdapter?.adapter.model).toBe("deepseek-reasoner");
			expect(compatAdapter?.supportsReasoning).toBe(true);
			expect(anthropicAdapter?.adapter.model).toBe("claude-sonnet-4-5");
			expect(anthropicAdapter?.adapter.name).toBe("anthropic");
			expect(geminiAdapter?.adapter.model).toBe("gemini-2.5-flash");
			expect(geminiAdapter?.adapter.name).toBe("gemini");

			const port = registry.asModelAdapterPort();
			expect(
				(await port.resolveAdapter({ modelId: "gpt-4o", providerId: "openai" })).providerId,
			).toBe("openai");
			expect(
				await registry.resolveAdapter({ modelId: "x", providerId: "unknown" }),
			).toBeUndefined();

			registry.stop();
		} finally {
			db.$client.close();
		}
	});

	test("discovers models for openai, openai-compatible, anthropic, and gemini via mocked fetch", async () => {
		const requests: Array<{ headers: Headers; url: string }> = [];
		const mockFetch = asFetch(async (input, init) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const headers = new Headers(init?.headers);
			requests.push({ headers, url });
			if (url === "https://api.openai.com/v1/models") {
				expect(headers.get("authorization")).toBe("Bearer k-openai");
				return Response.json({
					data: [
						{ id: "gpt-4o", owned_by: "openai" },
						{ id: "text-embedding-3-small", owned_by: "openai" },
					],
				});
			}
			if (url.startsWith("https://compat.example/v1/models")) {
				expect(new URL(url).searchParams.get("kind")).toBe("all");
				return Response.json({
					data: [
						{
							architecture: { modality: "text+image->text" },
							context_length: 256_000,
							id: "deepseek-r1",
							pricing: { completion: "0", prompt: "0" },
						},
						{ id: "dall-e-3" },
						{ id: "google/gemini-embedding-2" },
					],
				});
			}
			if (url === "https://api.anthropic.com/v1/models") {
				expect(headers.get("x-api-key")).toBe("k-anthropic");
				expect(headers.get("anthropic-version")).toBe("2023-06-01");
				return Response.json({
					data: [{ display_name: "Claude Sonnet 4.5", id: "claude-sonnet-4-5", type: "model" }],
					has_more: false,
				});
			}
			if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
				expect(url).toContain("key=k-gemini");
				return Response.json({
					models: [
						{
							displayName: "Gemini 2.5 Flash",
							inputTokenLimit: 1_048_576,
							name: "models/gemini-2.5-flash",
							outputTokenLimit: 65_536,
							supportedGenerationMethods: ["generateContent"],
						},
						{
							displayName: "Gemini Embedding 001",
							inputTokenLimit: 2_048,
							name: "models/gemini-embedding-001",
							outputTokenLimit: 1,
							supportedGenerationMethods: ["embedContent"],
						},
					],
				});
			}
			return new Response("not found", { status: 404 });
		});

		const openaiResult = await discoverAiProviderModels({
			apiKey: "k-openai",
			fetch: mockFetch,
			kind: "openai",
		});
		expect(openaiResult.models.map((m) => [m.id, m.modelType, m.supportsImage])).toEqual([
			["gpt-4o", "chat", true],
			["text-embedding-3-small", "embedding", false],
		]);

		const compatResult = await discoverAiProviderModels({
			apiKey: "k-compat",
			baseUrl: "https://compat.example/v1",
			fetch: mockFetch,
			kind: "openai-compatible",
		});
		expect(compatResult.models[0]).toMatchObject({
			contextWindow: 256_000,
			free: true,
			id: "deepseek-r1",
			supportsImage: true,
			supportsReasoning: true,
		});
		expect(compatResult.models[1]).toMatchObject({
			id: "dall-e-3",
			modelType: "image",
			supportsImageGeneration: true,
		});
		expect(compatResult.models[2]).toMatchObject({
			id: "google/gemini-embedding-2",
			modelType: "embedding",
			supportsTools: false,
		});

		const anthropicResult = await discoverAiProviderModels({
			apiKey: "k-anthropic",
			fetch: mockFetch,
			kind: "anthropic",
		});
		expect(anthropicResult.models).toEqual([
			expect.objectContaining({
				contextWindow: 200_000,
				id: "claude-sonnet-4-5",
				name: "Claude Sonnet 4.5",
				supportsImage: true,
				supportsReasoning: true,
				supportsTools: true,
				vendor: "anthropic",
			}),
		]);

		const geminiResult = await discoverAiProviderModels({
			apiKey: "k-gemini",
			fetch: mockFetch,
			kind: "gemini",
		});
		expect(geminiResult.models).toEqual([
			expect.objectContaining({
				contextWindow: 1_048_576,
				id: "gemini-2.5-flash",
				maxOutputTokens: 65_536,
				modelType: "chat",
				name: "Gemini 2.5 Flash",
				supportsImage: true,
				supportsReasoning: true,
				vendor: "google",
			}),
			expect.objectContaining({
				contextWindow: 2_048,
				id: "gemini-embedding-001",
				modelType: "embedding",
				supportsTools: false,
				vendor: "google",
			}),
			expect.objectContaining({
				capabilities: ["audio.live_interactive", "audio.live_duplex"],
				contextWindow: 64_000,
				id: "gemini-live-duplex-1",
				maxOutputTokens: 64_000,
				modelType: "audio",
			}),
			expect.objectContaining({
				capabilities: ["audio.live_interactive"],
				contextWindow: 64_000,
				id: "gemini-live-1",
				maxOutputTokens: 64_000,
				modelType: "audio",
			}),
		]);
		expect(requests).toHaveLength(4);
	});

	test("wires admin.aiProviders RPCs with audit entries and hot-refreshes lifecycle", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-ai-providers-rpc-"));
		directories.push(directory);
		const { app, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: "test-admin-password",
			TSUKAIMA_ADMIN_USERNAME: "admin",
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "admin", "test-admin-password");
			const rpc = async (path: string, body?: unknown) => {
				const res = await app.handle(
					new Request(`http://127.0.0.1/rpc/${path}`, {
						body: JSON.stringify({ json: body }),
						headers: { "content-type": "application/json", cookie },
						method: "POST",
					}),
				);
				expect(res.status).toBe(200);
				const payload = (await res.json()) as { json?: unknown };
				return payload.json;
			};

			expect(await rpc("admin/aiProviders/list")).toEqual([]);

			const upserted = (await rpc("admin/aiProviders/upsert", {
				apiKey: "rpc-secret-key",
				profile: {
					apiMode: "openai-completions",
					baseUrl: "http://127.0.0.1:1/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [{ enabled: true, id: "rpc-chat-model" }],
					name: "RPC Gateway",
				},
			})) as { configured: boolean; hasApiKey: boolean; providerId: string };
			expect(upserted).toMatchObject({
				configured: true,
				hasApiKey: true,
				providerId: "openai-compatible",
			});
			expect(JSON.stringify(upserted)).not.toContain("rpc-secret-key");
			expect(lifecycle.routingPolicies[0]?.primary).toEqual({
				modelId: "rpc-chat-model",
				providerId: "openai-compatible",
			});

			const deleted = (await rpc("admin/aiProviders/delete", {
				id: "openai-compatible",
			})) as { deleted: boolean; id: string };
			expect(deleted).toEqual({ deleted: true, id: "openai-compatible" });
			expect(lifecycle.routingPolicies[0]?.primary).toEqual({
				modelId: "fake-deterministic",
				providerId: "fake",
			});

			const audits = (await lifecycle.domainDatabase?.select().from(auditLog)) ?? [];
			expect(audits.map((row) => row.action)).toEqual(
				expect.arrayContaining(["ai-provider.upsert", "ai-provider.delete"]),
			);
			expect(JSON.stringify(audits)).not.toContain("rpc-secret-key");
		} finally {
			await lifecycle.stop();
		}
	});

	test("decideChoice routes openai-responses providers through /responses instead of /chat/completions", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-decision-responses-");
		const seenUrls: string[] = [];
		let registeredProvider:
			| {
					decideChoice?: (request: {
						context: string;
						instructions: string;
						maxTokens?: number;
						modelId?: string;
						options: Record<string, string>;
					}) => Promise<{ choice: string; modelId: string; providerId: string }>;
			  }
			| undefined;

		const fakeFetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			seenUrls.push(url);
			if (url.endsWith("/chat/completions")) {
				return new Response("Not Found", { status: 404 });
			}
			if (url.endsWith("/responses")) {
				const sse = [
					'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"resp-classifier","status":"in_progress"}}\n\n',
					'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}\n\n',
					'event: response.content_part.added\ndata: {"type":"response.content_part.added","output_index":0,"content_index":0,"item_id":"msg_1","part":{"type":"output_text","text":""}}\n\n',
					'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg_1","delta":"{\\"choice\\":\\"REPLY\\",\\"confidence\\":0.92,\\"reason\\":\\"direct question\\"}"}\n\n',
					'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"resp-classifier","status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"{\\"choice\\":\\"REPLY\\",\\"confidence\\":0.92,\\"reason\\":\\"direct question\\"}"}]}],"usage":{"input_tokens":10,"output_tokens":12,"total_tokens":22}}}\n\n',
				].join("");
				return new Response(sse, {
					headers: { "content-type": "text/event-stream" },
					status: 200,
				});
			}
			return new Response("Unexpected URL", { status: 500 });
		}) as typeof globalThis.fetch;

		try {
			const registry = new AiProviderRegistry({
				database: () => db,
				fetch: fakeFetch,
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
				pluginHost: () =>
					({
						registerModelProvider: (_owner: string, provider: typeof registeredProvider) => {
							registeredProvider = provider;
							return () => {};
						},
					}) as never,
			});
			await registry.start();
			await registry.upsert({
				apiKey: "k-resp",
				profile: {
					apiMode: "openai-responses",
					baseUrl: "https://responses.example/v1",
					enabled: true,
					id: "default",
					kind: "openai-compatible",
					models: [
						{
							enabled: true,
							id: "resp-classifier",
							modelType: "classifier",
						},
						{
							enabled: true,
							id: "resp-chat",
							modelType: "chat",
						},
					],
				},
			});

			const decision = await registeredProvider?.decideChoice?.({
				context: "Should I reply?",
				instructions: "Choose REPLY or SKIP",
				maxTokens: 256,
				modelId: "resp-classifier",
				options: { REPLY: "Reply", SKIP: "Skip" },
			});
			expect(decision).toMatchObject({
				choice: "REPLY",
				modelId: "resp-classifier",
				providerId: "openai-compatible",
			});
			expect(seenUrls).toEqual(["https://responses.example/v1/responses"]);

			const chatDecision = await registeredProvider?.decideChoice?.({
				context: "Should I reply?",
				instructions: "Choose REPLY or SKIP",
				maxTokens: 256,
				modelId: "resp-chat",
				options: { REPLY: "Reply", SKIP: "Skip" },
			});
			expect(chatDecision).toMatchObject({
				choice: "REPLY",
				modelId: "resp-chat",
				providerId: "openai-compatible",
			});
			expect(seenUrls).toEqual([
				"https://responses.example/v1/responses",
				"https://responses.example/v1/responses",
			]);
			registry.stop();
		} finally {
			db.$client.close();
		}
	});

	test("refuses stored key on changed kind or baseUrl and returns safe discovery errors (GAP-24)", async () => {
		const { db } = await makeTempDatabase("tsukaima-ai-providers-gap24-");
		const fetchedUrls: string[] = [];
		const mockFetch = asFetch(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			fetchedUrls.push(url);
			if (url.startsWith("https://saved.example/v1/models")) {
				return new Response("upstream secret leaked: stored-secret-key", { status: 401 });
			}
			return Response.json({ data: [{ id: "model-1" }] });
		});
		try {
			const registry = new AiProviderRegistry({
				database: () => db,
				fetch: mockFetch,
				logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			});
			await registry.start();
			await registry.upsert({
				apiKey: "stored-secret-key",
				profile: {
					apiMode: "openai-completions",
					baseUrl: "https://saved.example/v1",
					enabled: true,
					id: "custom",
					kind: "openai-compatible",
					models: [],
				},
			});

			// Upsert with changed baseUrl and no apiKey must fail with mismatch error.
			await expect(
				registry.upsert({
					profile: {
						apiMode: "openai-completions",
						baseUrl: "https://other.example/v1",
						enabled: true,
						id: "custom",
						kind: "openai-compatible",
						models: [],
					},
				}),
			).rejects.toBeInstanceOf(AiProviderKeyEndpointMismatchError);

			// Normalized equivalent URL (trailing slash, default port, uppercase host) is allowed.
			const sameEndpoint = await registry.upsert({
				profile: {
					apiMode: "openai-completions",
					baseUrl: "https://SAVED.example:443/v1/",
					enabled: true,
					id: "custom",
					kind: "openai-compatible",
					models: [],
					name: "Updated Name",
				},
			});
			expect(sameEndpoint.name).toBe("Updated Name");

			// Upsert with changed baseUrl AND explicit new key or null (clear) succeeds.
			const cleared = await registry.upsert({
				apiKey: null,
				profile: {
					apiMode: "openai-completions",
					baseUrl: "https://other.example/v1",
					enabled: true,
					id: "custom",
					kind: "openai-compatible",
					models: [],
				},
			});
			expect(cleared.hasApiKey).toBe(false);

			// Re-save key on saved.example for discoverModels checks.
			await registry.upsert({
				apiKey: "stored-secret-key",
				profile: {
					apiMode: "openai-completions",
					baseUrl: "https://saved.example/v1",
					enabled: true,
					id: "custom",
					kind: "openai-compatible",
					models: [],
				},
			});

			// discoverModels must refuse changed baseUrl or changed kind without calling fetch.
			await expect(
				registry.discoverModels({
					baseUrl: "https://attacker.example/v1",
					kind: "openai-compatible",
					profileId: "custom",
				}),
			).rejects.toBeInstanceOf(AiProviderKeyEndpointMismatchError);
			await expect(
				registry.discoverModels({
					kind: "anthropic",
					profileId: "custom",
				}),
			).rejects.toBeInstanceOf(AiProviderKeyEndpointMismatchError);
			expect(fetchedUrls).toHaveLength(0);

			// Safe discovery error carries HTTP status and never echoes body or key.
			let caught: unknown;
			try {
				await registry.discoverModels({
					baseUrl: "https://saved.example/v1/",
					kind: "openai-compatible",
					profileId: "custom",
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AiProviderDiscoveryError);
			const discoveryError = caught as AiProviderDiscoveryError;
			expect(discoveryError.status).toBe(401);
			expect(discoveryError.message).toContain("401");
			expect(discoveryError.message).not.toContain("stored-secret-key");
			expect(discoveryError.message).not.toContain("upstream secret leaked");

			// Explicit new apiKey allows discovery against a changed baseUrl.
			const discovered = await registry.discoverModels({
				apiKey: "fresh-key",
				baseUrl: "https://other.example/v1",
				kind: "openai-compatible",
				profileId: "custom",
			});
			expect(discovered.models.map((m) => m.id)).toEqual(["model-1"]);

			registry.stop();
		} finally {
			db.$client.close();
		}
	});
});
