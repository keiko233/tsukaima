import { describe, expect, test } from "bun:test";
import type {
	PluginLiveCancelInteractionRequest,
	PluginLiveCreateInteractionRequest,
	PluginLiveMintEphemeralTokenRequest,
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveRevokeEphemeralTokenRequest,
	PluginLiveSessionProvider,
	PluginModelProvider,
} from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { AiProviderRegistry } from "../src/services/ai-provider-registry.ts";
import type { PluginHost } from "../src/services/plugin-host.ts";
import { PluginModelBroker } from "../src/services/plugin-model-broker.ts";

const API_KEY = "synthetic-broker-live-key";

interface LiveCalls {
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly open: PluginLiveOpenServerWebSocketRequest[];
	readonly sent: string[];
	readonly closed: number[];
}

function liveSessionStub(): {
	readonly session: PluginLiveSessionProvider;
	readonly calls: LiveCalls;
} {
	const calls: LiveCalls = {
		cancel: [],
		closed: [],
		create: [],
		mint: [],
		open: [],
		revoke: [],
		sent: [],
	};
	const session: PluginLiveSessionProvider = {
		createLiveInteraction: (request) => {
			calls.create.push(request);
			return {
				capabilities: {
					emitsOutputInterrupted: false,
					supportsDiscreteTextInput: false,
					supportsFullDuplex: true,
				},
				interactionId: "int-1",
				modelId: "gemini-live-duplex-1",
				providerId: "stub",
			};
		},
		mintLiveEphemeralToken: (request) => {
			calls.mint.push(request);
			return { authToken: "auth_tokens/stub", expiresAt: "2026-12-18T00:20:00.000Z" };
		},
		revokeLiveEphemeralToken: (request) => {
			calls.revoke.push(request);
			return { revoked: true };
		},
		cancelLiveInteraction: (request) => {
			calls.cancel.push(request);
			return { cancelled: true, fallbackUsed: false };
		},
		openLiveServerWebSocket: (request) => {
			calls.open.push(request);
			return {
				close: (code) => {
					calls.closed.push(code ?? 0);
				},
				send: (data) => {
					calls.sent.push(typeof data === "string" ? data : "binary");
				},
			};
		},
	};
	return { calls, session };
}

function provider(
	id: string,
	liveSession?: PluginLiveSessionProvider,
	configured = true,
): PluginModelProvider {
	return {
		id,
		isConfigured: () => configured,
		createPort: () => ({ modelId: "", models: [], providerId: id }),
		...(liveSession === undefined ? {} : { liveSession }),
	};
}

function asFetch(
	fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
	return Object.assign(fn, { preconnect: () => {} }) as typeof globalThis.fetch;
}

describe("PluginModelBroker live interactions", () => {
	test("delegates all five live methods to the explicit provider's liveSession", async () => {
		const broker = new PluginModelBroker();
		const primary = liveSessionStub();
		const secondary = liveSessionStub();
		broker.registerProvider("test", provider("gemini", primary.session));
		broker.registerProvider("test", provider("backup", secondary.session));

		const created = await broker.createLiveInteraction({
			actionReliabilityMode: "auto",
			languageCode: "en-US",
			providerId: "backup",
			systemInstruction: "synthetic instruction",
			transport: "webrtc",
		});
		expect(created).toEqual({
			capabilities: {
				emitsOutputInterrupted: false,
				supportsDiscreteTextInput: false,
				supportsFullDuplex: true,
			},
			interactionId: "int-1",
			modelId: "gemini-live-duplex-1",
			providerId: "stub",
		});

		const minted = await broker.mintLiveEphemeralToken({
			interactionId: "int-1",
			maxDurationSeconds: 900,
			providerId: "backup",
		});
		expect(minted).toEqual({
			authToken: "auth_tokens/stub",
			expiresAt: "2026-12-18T00:20:00.000Z",
		});

		const revoked = await broker.revokeLiveEphemeralToken({
			authToken: "auth_tokens/abc",
			interactionId: "int-1",
			providerId: "backup",
		});
		expect(revoked).toEqual({ revoked: true });

		const cancelled = await broker.cancelLiveInteraction({
			interactionId: "int-1",
			providerId: "backup",
		});
		expect(cancelled).toEqual({ cancelled: true, fallbackUsed: false });

		const socket = await broker.openLiveServerWebSocket({
			interactionId: "int-1",
			onMessage: () => {},
			providerId: "backup",
		});
		socket.send("pcm");
		socket.close(1000, "done");

		expect(primary.calls.create).toHaveLength(0);
		expect(primary.calls.mint).toHaveLength(0);
		expect(primary.calls.revoke).toHaveLength(0);
		expect(primary.calls.cancel).toHaveLength(0);
		expect(primary.calls.open).toHaveLength(0);
		expect(secondary.calls.create[0]?.providerId).toBe("backup");
		expect(secondary.calls.mint[0]?.providerId).toBe("backup");
		expect(secondary.calls.revoke[0]?.providerId).toBe("backup");
		expect(secondary.calls.cancel[0]?.providerId).toBe("backup");
		expect(secondary.calls.open[0]?.providerId).toBe("backup");
		expect(secondary.calls.sent).toEqual(["pcm"]);
		expect(secondary.calls.closed).toEqual([1000]);
	});

	test("auto-selects the first configured live provider and skips unsupported or unconfigured ones", async () => {
		const broker = new PluginModelBroker();
		const disabled = liveSessionStub();
		const first = liveSessionStub();
		const second = liveSessionStub();
		broker.registerProvider("test", provider("plain"));
		broker.registerProvider("test", provider("disabled", disabled.session, false));
		broker.registerProvider("test", provider("first", first.session));
		broker.registerProvider("test", provider("second", second.session));

		await expect(broker.mintLiveEphemeralToken({ interactionId: "int-1" })).resolves.toEqual({
			authToken: "auth_tokens/stub",
			expiresAt: "2026-12-18T00:20:00.000Z",
		});
		expect(first.calls.mint).toHaveLength(1);
		expect(first.calls.mint[0]?.providerId).toBeUndefined();
		expect(disabled.calls.mint).toHaveLength(0);
		expect(second.calls.mint).toHaveLength(0);
	});

	test("rejects missing, unsupported, and unconfigured live providers", async () => {
		const createInput = {
			actionReliabilityMode: "auto" as const,
			languageCode: "en-US",
			systemInstruction: "synthetic instruction",
			transport: "webrtc" as const,
		};
		const callers = (broker: PluginModelBroker) => [
			() => broker.createLiveInteraction(createInput),
			() => broker.mintLiveEphemeralToken({ interactionId: "int-1" }),
			() =>
				broker.revokeLiveEphemeralToken({
					authToken: "auth_tokens/stub",
					interactionId: "int-1",
				}),
			() => broker.cancelLiveInteraction({ interactionId: "int-1" }),
			() => broker.openLiveServerWebSocket({ interactionId: "int-1", onMessage: () => {} }),
		];

		const empty = new PluginModelBroker();
		for (const call of callers(empty)) {
			await expect(call()).rejects.toThrow("No live interaction provider is registered");
		}

		const unsupported = new PluginModelBroker();
		unsupported.registerProvider("test", provider("plain"));
		for (const call of callers(unsupported)) {
			await expect(call()).rejects.toThrow("No live interaction provider is registered");
		}

		const unconfigured = new PluginModelBroker();
		const stub = liveSessionStub();
		unconfigured.registerProvider("test", provider("off", stub.session, false));
		for (const call of callers(unconfigured)) {
			await expect(call()).rejects.toThrow("Live interaction provider is not configured");
		}

		await expect(
			unconfigured.createLiveInteraction({ ...createInput, providerId: "missing" }),
		).rejects.toThrow("Model provider is not registered");
		unsupported.registerProvider("test", provider("live", stub.session));
		await expect(
			unsupported.createLiveInteraction({ ...createInput, providerId: "plain" }),
		).rejects.toThrow("Model provider does not support live interactions");
		await expect(
			unconfigured.createLiveInteraction({ ...createInput, providerId: "off" }),
		).rejects.toThrow("Live interaction provider is not configured");
	});

	test("wires Gemini liveSession from server-side provider credentials", async () => {
		const requests: {
			readonly url: string;
			readonly headers: Record<string, string>;
			readonly body: unknown;
		}[] = [];
		const fetchImpl = asFetch(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const bodyText = typeof init?.body === "string" ? init.body : undefined;
			requests.push({
				url,
				headers: Object.fromEntries(new Headers(init?.headers).entries()),
				body: bodyText === undefined ? undefined : JSON.parse(bodyText),
			});
			return new Response(JSON.stringify({ id: "int-registry-1" }), {
				headers: { "content-type": "application/json" },
				status: 200,
			});
		});
		const providers = new Map<string, PluginModelProvider>();
		const host = {
			registerModelProvider: (_ownerId: string, registered: PluginModelProvider) => {
				providers.set(registered.id, registered);
				return () => {
					providers.delete(registered.id);
				};
			},
		} as unknown as PluginHost;
		const registry = new AiProviderRegistry({
			database: () => undefined,
			env: { GEMINI_API_KEY: API_KEY, OPENAI_API_KEY: "synthetic-openai-key" },
			fetch: fetchImpl,
			logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			pluginHost: () => host,
		});
		try {
			await registry.start();
			await registry.upsert({
				profile: {
					baseUrl: "https://live.example.test",
					enabled: true,
					id: "default",
					kind: "gemini",
					models: [{ enabled: true, id: "gemini-live-duplex-1", modelType: "audio" }],
				},
			});
			await registry.upsert({
				profile: {
					enabled: true,
					id: "default",
					kind: "openai",
					models: [{ enabled: true, id: "chat-test" }],
				},
			});

			const gemini = providers.get("gemini");
			expect(gemini).toBeDefined();
			expect(gemini?.liveSession).toBeDefined();
			expect(providers.get("openai")?.liveSession).toBeUndefined();
			expect(JSON.stringify(gemini)).not.toContain(API_KEY);

			const broker = new PluginModelBroker();
			broker.registerProvider("ai-providers", gemini!);
			const created = await broker.createLiveInteraction({
				actionReliabilityMode: "auto",
				languageCode: "en-US",
				systemInstruction: "synthetic instruction",
				transport: "webrtc",
			});

			expect(requests).toHaveLength(1);
			expect(requests[0]!.url).toBe("https://live.example.test/v1beta/interactions");
			expect(requests[0]!.headers).toEqual({
				"content-type": "application/json",
				"x-goog-api-key": API_KEY,
			});
			expect(requests[0]!.body).toMatchObject({
				input_mode: "silent",
				model: "gemini-live-duplex-1",
				store: false,
				system_instruction: "synthetic instruction",
			});
			expect(created).toMatchObject({
				interactionId: "int-registry-1",
				modelId: "gemini-live-duplex-1",
				providerId: "gemini",
			});
			expect(JSON.stringify(created)).not.toContain(API_KEY);
		} finally {
			registry.stop();
		}
	});
});
