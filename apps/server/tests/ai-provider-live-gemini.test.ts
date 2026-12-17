import { describe, expect, test } from "bun:test";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_BASE_URL,
	GEMINI_LIVE_DUPLEX_MODEL,
	GeminiLiveInteractionsClient,
	buildGeminiLiveCreateInteractionWire,
	resolveGeminiLiveModelId,
} from "../src/services/ai-provider-live-gemini.ts";
import {
	API_KEY,
	HEX_TOKEN,
	NOW,
	OTHER_HEX_TOKEN,
	captureError,
	createFetch,
	createRequest,
	expectNoKey,
	jsonResponse,
} from "./ai-provider-live-gemini-fixtures.ts";

describe("Gemini Live model routing", () => {
	test("auto-routes unpinned requests by reliability mode and language", () => {
		expect(
			resolveGeminiLiveModelId({
				actionReliabilityMode: "deterministic_agent",
				languageCode: "en-US",
			}),
		).toBe(GEMINI_LIVE_1_MODEL);
		expect(resolveGeminiLiveModelId({ actionReliabilityMode: "auto", languageCode: "zh-CN" })).toBe(
			GEMINI_LIVE_1_MODEL,
		);
		expect(resolveGeminiLiveModelId({ actionReliabilityMode: "auto", languageCode: "ja-JP" })).toBe(
			GEMINI_LIVE_1_MODEL,
		);
		expect(
			resolveGeminiLiveModelId({ actionReliabilityMode: "duplex_collab", languageCode: "zh-CN" }),
		).toBe(GEMINI_LIVE_DUPLEX_MODEL);
		expect(resolveGeminiLiveModelId({ actionReliabilityMode: "auto", languageCode: "en-US" })).toBe(
			GEMINI_LIVE_DUPLEX_MODEL,
		);
		expect(resolveGeminiLiveModelId({})).toBe(GEMINI_LIVE_DUPLEX_MODEL);
	});

	test("honors pinned model ids and treats auto as unpinned", () => {
		expect(
			resolveGeminiLiveModelId({
				actionReliabilityMode: "duplex_collab",
				modelId: GEMINI_LIVE_1_MODEL,
			}),
		).toBe(GEMINI_LIVE_1_MODEL);
		expect(
			resolveGeminiLiveModelId({
				actionReliabilityMode: "deterministic_agent",
				modelId: GEMINI_LIVE_DUPLEX_MODEL,
			}),
		).toBe(GEMINI_LIVE_DUPLEX_MODEL);
		expect(
			resolveGeminiLiveModelId({
				actionReliabilityMode: "deterministic_agent",
				languageCode: "en-US",
				modelId: "auto",
			}),
		).toBe(GEMINI_LIVE_1_MODEL);
		expect(resolveGeminiLiveModelId({ languageCode: "ja-JP", modelId: "custom-live" })).toBe(
			"custom-live",
		);
	});
});

describe("Gemini Live create interaction wire", () => {
	test("sends the exact Duplex WebRTC body and headers", async () => {
		const { fetchImpl, requests } = createFetch(() => jsonResponse({ id: "int-1" }));
		const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
		const result = await client.createLiveInteraction(
			createRequest({
				enableVideo: true,
				inputSteps: [
					{ type: "user_input", content: [{ type: "text", text: "hello" }] },
					{ type: "model_output", content: [{ type: "text", text: "hi" }] },
				],
				thinkingLevel: "minimal",
				tools: [
					{
						name: "device_inspect",
						description: "Inspect the current screen",
						parameters: { type: "object", properties: {} },
					},
				],
				voiceName: "Puck",
			}),
		);

		expect(requests).toHaveLength(1);
		const request = requests[0]!;
		expect(request.url).toBe(`${GEMINI_LIVE_BASE_URL}/v1beta/interactions`);
		expect(request.url).not.toContain(API_KEY);
		expect(request.method).toBe("POST");
		expect(request.headers).toEqual({
			"content-type": "application/json",
			"x-goog-api-key": API_KEY,
		});
		expect(request.body).toEqual({
			store: false,
			model: GEMINI_LIVE_DUPLEX_MODEL,
			system_instruction: "synthetic test system instruction",
			input_mode: "silent",
			input: [
				{ type: "user_input", content: [{ type: "text", text: "hello" }] },
				{ type: "model_output", content: [{ type: "text", text: "hi" }] },
			],
			tools: [
				{
					type: "function",
					name: "device_inspect",
					description: "Inspect the current screen",
					parameters: { type: "object", properties: {} },
				},
			],
			generation_config: {
				thinking_level: "medium",
				speech_config: [{ voice: "Puck", language: "en-US" }],
			},
		});
		expect(result).toEqual({
			capabilities: {
				emitsOutputInterrupted: false,
				supportsDiscreteTextInput: false,
				supportsFullDuplex: true,
			},
			interactionId: "int-1",
			modelId: GEMINI_LIVE_DUPLEX_MODEL,
			providerId: "gemini",
			webrtcEndpointUrl: `${GEMINI_LIVE_BASE_URL}/v1beta/interactions/int-1:webrtc`,
		});
		expectNoKey(result);
	});

	test("sends Live 1 server_ws audio, video proactivity, and default thinking", async () => {
		const { fetchImpl, requests } = createFetch(() =>
			jsonResponse({ interaction: { id: "int/with space" } }),
		);
		const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
		const result = await client.createLiveInteraction(
			createRequest({
				enableVideo: true,
				modelId: GEMINI_LIVE_1_MODEL,
				systemInstruction: "synthetic live system instruction",
				tools: [
					{
						name: "realtime_device_inspect",
						description: "Inspect",
						parameters: { type: "object" },
					},
				],
				transport: "server_ws",
			}),
		);

		expect(requests[0]!.body).toEqual({
			store: false,
			model: GEMINI_LIVE_1_MODEL,
			system_instruction: "synthetic live system instruction",
			input_mode: "silent",
			input: [],
			tools: [
				{
					type: "function",
					name: "realtime_device_inspect",
					description: "Inspect",
					parameters: { type: "object" },
				},
			],
			generation_config: {
				thinking_level: "low",
				speech_config: [{ voice: "Fola", language: "en-US" }],
				audio_config: { input_stream: "audio/pcm;rate=16000", vad_mode: "auto" },
				proactivity_config: { proactive_video: true },
			},
		});
		expect(result).toEqual({
			capabilities: {
				emitsOutputInterrupted: true,
				supportsDiscreteTextInput: true,
				supportsFullDuplex: false,
			},
			interactionId: "int/with space",
			modelId: GEMINI_LIVE_1_MODEL,
			providerId: "gemini",
		});
		expectNoKey(result);
	});

	test("keeps Duplex audio_config VAD-free and omits proactivity_config", () => {
		const duplex = buildGeminiLiveCreateInteractionWire(
			createRequest({
				actionReliabilityMode: "duplex_collab",
				enableVideo: true,
				systemInstruction: "synthetic",
				transport: "server_ws",
			}),
		);
		expect(duplex.body.generation_config).toEqual({
			thinking_level: "medium",
			speech_config: [{ voice: "Fola", language: "en-US" }],
			audio_config: { input_stream: "audio/pcm;rate=16000" },
		});

		const liveNoTools = buildGeminiLiveCreateInteractionWire(
			createRequest({
				actionReliabilityMode: "deterministic_agent",
				enableVideo: true,
				systemInstruction: "synthetic",
				transport: "webrtc",
			}),
		);
		expect(liveNoTools.body.tools).toEqual([]);
		expect(liveNoTools.body.input).toEqual([]);
		expect(liveNoTools.body.generation_config).toEqual({
			speech_config: [{ voice: "Fola", language: "en-US" }],
			proactivity_config: { proactive_video: true },
		});
	});

	test("normalizes custom base URLs and redacts a provider id containing the key", async () => {
		const { fetchImpl, requests } = createFetch(() => jsonResponse({ id: "int-9" }));
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			baseUrl: "http://live.example.test/v1beta/",
			fetch: fetchImpl,
			providerId: `gemini-${API_KEY}`,
		});
		const result = await client.createLiveInteraction(createRequest());
		expect(requests[0]!.url).toBe("http://live.example.test/v1beta/interactions");
		expect(result.providerId).toBe("gemini-[REDACTED]");
		expect(result.webrtcEndpointUrl).toBe(
			"http://live.example.test/v1beta/interactions/int-9:webrtc",
		);
		expectNoKey(result);
	});
});

describe("Gemini Live ephemeral token lifecycle", () => {
	test("mints a token with expire_time now + duration + 300s and a 20h cap", async () => {
		const { fetchImpl, requests } = createFetch((request) => {
			if (request.hasBody)
				return jsonResponse({
					auth_token: `auth_tokens/${HEX_TOKEN}`,
					expires_at: "2026-12-18T00:20:00.000Z",
				});
			return jsonResponse({});
		});
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			now: () => NOW,
		});
		const minted = await client.mintLiveEphemeralToken({
			interactionId: "int/1 2",
			maxDurationSeconds: 900,
		});
		expect(requests[0]).toMatchObject({
			url: `${GEMINI_LIVE_BASE_URL}/v1beta/interactions/int%2F1%202/auth_tokens`,
			method: "POST",
			headers: { "content-type": "application/json", "x-goog-api-key": API_KEY },
			body: { expire_time: new Date(NOW + 1_200_000).toISOString() },
		});
		expect(minted).toEqual({
			authToken: `auth_tokens/${HEX_TOKEN}`,
			expiresAt: "2026-12-18T00:20:00.000Z",
		});
		expectNoKey(minted);

		await client.mintLiveEphemeralToken({
			interactionId: "int-1",
			maxDurationSeconds: 90_000,
		});
		expect(requests[1]!.body).toEqual({
			expire_time: new Date(NOW + 20 * 60 * 60 * 1_000).toISOString(),
		});

		const fallback = await client.mintLiveEphemeralToken({ interactionId: "int-1" });
		expect(requests[2]!.body).toEqual({
			expire_time: new Date(NOW + 1_200_000).toISOString(),
		});
		expect(fallback.expiresAt).toBe(new Date(NOW + 1_200_000).toISOString());
	});

	test("reads name tokens and rejects invalid mint responses", async () => {
		const { fetchImpl } = createFetch(() => jsonResponse({ name: `auth_tokens/${HEX_TOKEN}` }));
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			now: () => NOW,
		});
		const result = await client.mintLiveEphemeralToken({ interactionId: "int-1" });
		expect(result.authToken).toBe(`auth_tokens/${HEX_TOKEN}`);
		expect(result.expiresAt).toBe(new Date(NOW + 1_200_000).toISOString());

		const { fetchImpl: badFetch } = createFetch(() =>
			jsonResponse({ expires_at: "2026-12-18T00:20:00.000Z" }),
		);
		const badClient = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: badFetch });
		const error = await captureError(() =>
			badClient.mintLiveEphemeralToken({ interactionId: "int-1" }),
		);
		expect(error.code).toBe("LIVE_INVALID_RESPONSE");
		expectNoKey(error);
	});

	test("revokes prefixed or bare 64-hex tokens and ignores invalid shapes", async () => {
		const { fetchImpl, requests } = createFetch(() => new Response(null, { status: 204 }));
		const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
		await expect(
			client.revokeLiveEphemeralToken({
				authToken: `auth_tokens/${HEX_TOKEN}`,
				interactionId: "int/1",
			}),
		).resolves.toEqual({ revoked: true });
		expect(requests[0]).toMatchObject({
			url: `${GEMINI_LIVE_BASE_URL}/v1beta/interactions/int%2F1/auth_tokens/${HEX_TOKEN}`,
			method: "DELETE",
			headers: { "x-goog-api-key": API_KEY },
			hasBody: false,
		});
		await expect(
			client.revokeLiveEphemeralToken({ authToken: OTHER_HEX_TOKEN, interactionId: "int-1" }),
		).resolves.toEqual({ revoked: true });

		const before = requests.length;
		for (const authToken of ["short", "z".repeat(64), `${HEX_TOKEN}0`, API_KEY]) {
			await expect(
				client.revokeLiveEphemeralToken({ authToken, interactionId: "int-1" }),
			).resolves.toEqual({ revoked: false });
		}
		expect(requests).toHaveLength(before);
	});

	test("maps 404 revocation to revoked false and other failures to errors", async () => {
		const { fetchImpl: notFoundFetch } = createFetch(() => new Response(null, { status: 404 }));
		const notFound = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: notFoundFetch,
		});
		await expect(
			notFound.revokeLiveEphemeralToken({ authToken: HEX_TOKEN, interactionId: "int-1" }),
		).resolves.toEqual({ revoked: false });

		const { fetchImpl: failingFetch } = createFetch(() => new Response(null, { status: 500 }));
		const failing = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: failingFetch });
		const error = await captureError(() =>
			failing.revokeLiveEphemeralToken({ authToken: HEX_TOKEN, interactionId: "int-1" }),
		);
		expect(error.code).toBe("LIVE_UPSTREAM_ERROR");
		expect(error.status).toBe(500);
		expectNoKey(error);
	});
});
