import { describe, expect, test } from "bun:test";
import { EventType, chat, type AnyTextAdapter, type StreamChunk } from "@tanstack/ai";
import {
	OpenAICompatibleChatAdapter,
	OpenAICompatibleResponsesAdapter,
} from "@tanstack/ai-openai/compatible";
import {
	DEEPSEEK_THINKING_LEVELS,
	GLM_THINKING_LEVELS,
	OPENAI_THINKING_LEVELS,
	OpenAIRequestTimeoutError,
	QWEN_THINKING_LEVELS,
	compatibleReasoningLevels,
	createAnthropicAdapter,
	createFakeAdapter,
	createGeminiAdapter,
	createOpenAICompatibleAdapter,
	createTanStackModelAdapterPort,
	sanitizeStreamChunks,
	sanitizerOptionsFrom,
	thinkingLevelsFor,
	wrapAdapterWithStreamSanitizer,
} from "./index.ts";

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
	const items: T[] = [];
	for await (const item of iterable) items.push(item);
	return items;
}

function asFetch(
	fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
	return Object.assign(fn, { preconnect: () => {} }) as typeof globalThis.fetch;
}

const hangingFetch = asFetch(
	async (_input, init) =>
		await new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				reject(init.signal?.reason ?? new Error("aborted"));
			});
		}),
);

async function* chunksOf(items: readonly StreamChunk[]): AsyncGenerator<StreamChunk> {
	for (const item of items) yield item;
}

function sseResponse(events: readonly unknown[]): Response {
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
		status: 200,
	});
}

describe("stream-sanitizer", () => {
	test("drops TOOL_CALL_START/ARGS/END with empty or whitespace toolCallName and continuation chunks", async () => {
		const dropped: Array<{
			reason: string;
			toolCallId?: string | undefined;
			toolCallName?: string | undefined;
		}> = [];
		const stream = chunksOf([
			{ model: "m", runId: "r1", threadId: "t1", timestamp: 1, type: EventType.RUN_STARTED },
			{
				model: "m",
				timestamp: 2,
				toolCallId: "ghost-1",
				toolCallName: "",
				type: EventType.TOOL_CALL_START,
			},
			{
				delta: '{"q":"bad"}',
				model: "m",
				timestamp: 3,
				toolCallId: "ghost-1",
				type: EventType.TOOL_CALL_ARGS,
			},
			{
				model: "m",
				timestamp: 4,
				toolCallId: "ghost-1",
				type: EventType.TOOL_CALL_END,
			},
			{
				model: "m",
				timestamp: 5,
				toolCallId: "ghost-ws",
				toolCallName: "   ",
				type: EventType.TOOL_CALL_START,
			},
			{
				model: "m",
				timestamp: 6,
				toolCallId: "valid-1",
				toolCallName: "echo",
				type: EventType.TOOL_CALL_START,
			},
			{
				delta: '{"text":"hi"}',
				model: "m",
				timestamp: 7,
				toolCallId: "valid-1",
				type: EventType.TOOL_CALL_ARGS,
			},
			{
				model: "m",
				timestamp: 8,
				toolCallId: "valid-1",
				type: EventType.TOOL_CALL_END,
			},
			{
				finishReason: "tool_calls",
				model: "m",
				runId: "r1",
				threadId: "t1",
				timestamp: 9,
				type: EventType.RUN_FINISHED,
			},
		] as StreamChunk[]);

		const result = await collect(
			sanitizeStreamChunks(stream, {
				onDroppedGhostToolCall: (info) => dropped.push(info),
			}),
		);

		expect(result.map((chunk) => chunk.type)).toEqual([
			EventType.RUN_STARTED,
			EventType.TOOL_CALL_START,
			EventType.TOOL_CALL_ARGS,
			EventType.TOOL_CALL_END,
			EventType.RUN_FINISHED,
		]);
		expect(dropped).toEqual([
			{ reason: "empty-tool-call-name", toolCallId: "ghost-1", toolCallName: "" },
			{ reason: "dropped-tool-call-continuation", toolCallId: "ghost-1" },
			{ reason: "dropped-tool-call-continuation", toolCallId: "ghost-1" },
			{ reason: "empty-tool-call-name", toolCallId: "ghost-ws", toolCallName: "   " },
		]);
	});

	test("drops TOOL_CALL_START/ARGS/END with empty or whitespace toolCallId", async () => {
		const dropped: Array<{
			reason: string;
			toolCallId?: string | undefined;
			toolCallName?: string | undefined;
		}> = [];
		const stream = chunksOf([
			{
				model: "m",
				timestamp: 1,
				toolCallId: "",
				toolCallName: "echo",
				type: EventType.TOOL_CALL_START,
			},
			{
				delta: "{}",
				model: "m",
				timestamp: 2,
				toolCallId: "  ",
				type: EventType.TOOL_CALL_ARGS,
			},
			{
				model: "m",
				timestamp: 3,
				toolCallId: "",
				type: EventType.TOOL_CALL_END,
			},
			{
				messageId: "msg-1",
				model: "m",
				role: "assistant",
				timestamp: 4,
				type: EventType.TEXT_MESSAGE_START,
			},
			{
				delta: "hello",
				messageId: "msg-1",
				model: "m",
				timestamp: 5,
				type: EventType.TEXT_MESSAGE_CONTENT,
			},
			{
				messageId: "msg-1",
				model: "m",
				timestamp: 6,
				type: EventType.TEXT_MESSAGE_END,
			},
		] as unknown as StreamChunk[]);

		const result = await collect(
			sanitizeStreamChunks(stream, {
				onDroppedGhostToolCall: (info) => dropped.push(info),
			}),
		);

		expect(result.map((chunk) => chunk.type)).toEqual([
			EventType.TEXT_MESSAGE_START,
			EventType.TEXT_MESSAGE_CONTENT,
			EventType.TEXT_MESSAGE_END,
		]);
		expect(dropped).toEqual([
			{ reason: "empty-tool-call-id", toolCallId: "", toolCallName: "echo" },
			{ reason: "empty-tool-call-id", toolCallId: "  " },
			{ reason: "empty-tool-call-id", toolCallId: "" },
		]);
	});

	test("sanitizerOptionsFrom(false) disables dropping", async () => {
		const stream = chunksOf([
			{
				model: "m",
				timestamp: 1,
				toolCallId: "id-1",
				toolCallName: "",
				type: EventType.TOOL_CALL_START,
			},
		] as unknown as StreamChunk[]);
		const result = await collect(sanitizeStreamChunks(stream, sanitizerOptionsFrom(false)));
		expect(result).toHaveLength(1);
	});
});

describe("openai-compatible adapter", () => {
	test("maps thinking levels for DeepSeek, GLM, Qwen, and OpenAI", () => {
		expect(thinkingLevelsFor("deepseek", "deepseek-reasoner")).toBe(DEEPSEEK_THINKING_LEVELS);
		expect(thinkingLevelsFor("zhipu", "glm-4.5")).toBe(GLM_THINKING_LEVELS);
		expect(thinkingLevelsFor("dashscope", "qwen3")).toBe(QWEN_THINKING_LEVELS);
		expect(thinkingLevelsFor("gateway", "custom-model")).toBe(OPENAI_THINKING_LEVELS);

		expect(compatibleReasoningLevels(DEEPSEEK_THINKING_LEVELS)).toEqual({
			high: "high",
			max: "high",
			medium: "high",
			xhigh: "high",
		});
		expect(compatibleReasoningLevels(GLM_THINKING_LEVELS)).toEqual({
			high: "high",
			low: "low",
			max: "high",
			medium: "medium",
			minimal: "low",
			xhigh: "high",
		});
	});

	test("wraps OpenAICompatibleChatAdapter and extracts DeepSeek/GLM/Qwen reasoning while defending against ghost tool calls", async () => {
		const seenUrls: string[] = [];
		const fetchImpl = asFetch(async (input) => {
			seenUrls.push(
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
			);
			return sseResponse([
				{
					choices: [{ delta: { reasoning_content: "step 1 " }, index: 0 }],
					id: "chatcmpl-1",
					model: "deepseek-reasoner",
				},
				{
					choices: [{ delta: { reasoning: "step 2" }, index: 0 }],
					id: "chatcmpl-1",
					model: "deepseek-reasoner",
				},
				{
					choices: [
						{
							delta: {
								tool_calls: [
									{ function: { arguments: "{}", name: "" }, id: "tool-call-1", index: 0 },
								],
							},
							index: 0,
						},
					],
					id: "chatcmpl-1",
					model: "deepseek-reasoner",
				},
				{
					choices: [{ delta: { content: "final answer" }, index: 0 }],
					id: "chatcmpl-1",
					model: "deepseek-reasoner",
				},
				{
					choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
					id: "chatcmpl-1",
					model: "deepseek-reasoner",
					usage: { completion_tokens: 10, prompt_tokens: 5, total_tokens: 15 },
				},
			]);
		});

		const adapter = createOpenAICompatibleAdapter("deepseek-reasoner", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: fetchImpl,
			name: "deepseek",
		});
		expect(adapter).toBeInstanceOf(OpenAICompatibleChatAdapter);

		const { chunks } = await chat({
			adapter,
			messages: [{ content: "hi", role: "user" }],
			stream: false,
			threadId: "thread-1",
		});

		expect(seenUrls).toEqual(["https://api.example.test/v1/chat/completions"]);
		const reasoningDeltas = chunks
			.filter(
				(chunk): chunk is Extract<StreamChunk, { type: "REASONING_MESSAGE_CONTENT" }> =>
					chunk.type === EventType.REASONING_MESSAGE_CONTENT,
			)
			.map((chunk) => chunk.delta);
		const textDeltas = chunks
			.filter(
				(chunk): chunk is Extract<StreamChunk, { type: "TEXT_MESSAGE_CONTENT" }> =>
					chunk.type === EventType.TEXT_MESSAGE_CONTENT,
			)
			.map((chunk) => chunk.delta);
		const toolStarts = chunks.filter((chunk) => chunk.type === EventType.TOOL_CALL_START);

		expect(reasoningDeltas).toEqual(["step 1 ", "step 2"]);
		expect(textDeltas).toEqual(["final answer"]);
		expect(toolStarts).toEqual([]);
	});

	test("omits reasoning_effort on omitted DeepSeek levels and off instead of clamping upward to high", async () => {
		const seenBodies: Record<string, unknown>[] = [];
		const fetchImpl = asFetch(async (_input, init) => {
			seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return sseResponse([
				{ choices: [{ delta: { content: "ok" }, index: 0 }], id: "chatcmpl-r", model: "deepseek" },
				{
					choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
					id: "chatcmpl-r",
					model: "deepseek",
				},
			]);
		});

		const deepseekLevels = compatibleReasoningLevels(DEEPSEEK_THINKING_LEVELS);
		expect("minimal" in deepseekLevels).toBe(true);
		expect("low" in deepseekLevels).toBe(true);
		expect("off" in deepseekLevels).toBe(true);
		expect(deepseekLevels.minimal).toBeUndefined();
		expect(deepseekLevels.low).toBeUndefined();
		expect(deepseekLevels.off).toBeUndefined();

		const chatAdapter = createOpenAICompatibleAdapter("group/deepseek-v4.1-flash-mixed", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: fetchImpl,
			name: "openai-compatible",
		});

		for (const level of ["minimal", "low", "off", "medium", "high"] as const) {
			await chat({
				adapter: chatAdapter,
				messages: [{ content: `level=${level}`, role: "user" }],
				reasoning: level,
				stream: false,
				threadId: `thread-${level}`,
			});
		}

		// Object-form reasoning option on an omitted level must also be stripped.
		await chat({
			adapter: chatAdapter,
			messages: [{ content: "level=object-minimal", role: "user" }],
			reasoning: { level: "minimal", summary: true },
			stream: false,
			threadId: "thread-object-minimal",
		});

		expect(seenBodies.map((body) => body.reasoning_effort)).toEqual([
			undefined,
			undefined,
			undefined,
			"high",
			"high",
			undefined,
		]);

		// structuredOutput and structuredOutputStream pass reasoning nested under chatOptions.
		const structuredBodies: Record<string, unknown>[] = [];
		const structuredAdapter = createOpenAICompatibleAdapter("deepseek-reasoner", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: asFetch(async (_input, init) => {
				structuredBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				const body = JSON.stringify({
					choices: [
						{
							finish_reason: "stop",
							index: 0,
							message: { content: '{"ok":true}', role: "assistant" },
						},
					],
					id: "chatcmpl-struct",
					model: "deepseek-reasoner",
				});
				return new Response(body, {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			}),
			name: "deepseek",
		});
		const outputSchema = {
			additionalProperties: false,
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			type: "object",
		};
		await chat({
			adapter: structuredAdapter,
			messages: [{ content: "struct=minimal", role: "user" }],
			outputSchema,
			reasoning: { level: "minimal", summary: true },
			stream: false,
			threadId: "thread-struct-minimal",
		});
		await chat({
			adapter: structuredAdapter,
			messages: [{ content: "struct=high", role: "user" }],
			outputSchema,
			reasoning: { level: "high", summary: true },
			stream: false,
			threadId: "thread-struct-high",
		});
		expect(structuredBodies.map((body) => body.reasoning_effort)).toEqual([undefined, "high"]);

		const streamBodies: Record<string, unknown>[] = [];
		const streamStructuredAdapter = createOpenAICompatibleAdapter("deepseek-reasoner", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: asFetch(async (_input, init) => {
				streamBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return sseResponse([
					{
						choices: [{ delta: { content: '{"ok":true}' }, index: 0 }],
						id: "chatcmpl-s",
						model: "deepseek-reasoner",
					},
					{
						choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
						id: "chatcmpl-s",
						model: "deepseek-reasoner",
					},
				]);
			}),
			name: "deepseek",
		});
		await collect(
			chat({
				adapter: streamStructuredAdapter,
				messages: [{ content: "stream-struct=low", role: "user" }],
				outputSchema,
				reasoning: { level: "low", summary: true },
				stream: true,
				threadId: "thread-stream-struct-low",
			}),
		);
		expect(streamBodies.map((body) => body.reasoning_effort)).toEqual([undefined]);

		const glmBodies: Record<string, unknown>[] = [];
		const glmAdapter = createOpenAICompatibleAdapter("glm-4.5", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: asFetch(async (_input, init) => {
				glmBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return sseResponse([
					{ choices: [{ delta: { content: "ok" }, index: 0 }], id: "chatcmpl-g", model: "glm-4.5" },
					{
						choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
						id: "chatcmpl-g",
						model: "glm-4.5",
					},
				]);
			}),
			name: "zhipu",
		});

		for (const level of ["off", "minimal"] as const) {
			await chat({
				adapter: glmAdapter,
				messages: [{ content: `glm=${level}`, role: "user" }],
				reasoning: level,
				stream: false,
				threadId: `thread-glm-${level}`,
			});
		}
		expect(glmBodies.map((body) => body.reasoning_effort)).toEqual([undefined, "low"]);
	});

	test("supports OpenAICompatibleResponsesAdapter when api is responses and omits reasoning for omitted levels", async () => {
		const seenBodies: Record<string, unknown>[] = [];
		const adapter = createOpenAICompatibleAdapter("deepseek-reasoner", {
			api: "responses",
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: asFetch(async (_input, init) => {
				seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				const body = [
					`event: response.completed\ndata: ${JSON.stringify({
						response: {
							id: "resp-1",
							model: "deepseek-reasoner",
							output: [
								{
									content: [{ text: "ok", type: "output_text" }],
									role: "assistant",
									type: "message",
								},
							],
							status: "completed",
						},
						type: "response.completed",
					})}\n\n`,
				].join("");
				return new Response(body, {
					headers: { "content-type": "text/event-stream" },
					status: 200,
				});
			}),
			name: "deepseek",
		});
		expect(adapter).toBeInstanceOf(OpenAICompatibleResponsesAdapter);

		for (const level of ["minimal", "high"] as const) {
			await chat({
				adapter,
				messages: [{ content: `resp=${level}`, role: "user" }],
				reasoning: level,
				stream: false,
				threadId: `thread-resp-${level}`,
			});
		}
		expect(seenBodies[0]?.reasoning).toBeUndefined();
		expect((seenBodies[1]?.reasoning as { effort?: string } | undefined)?.effort).toBe("high");
	});

	test("throws OpenAIRequestTimeoutError when fetch hangs past timeoutMs", async () => {
		const adapter = createOpenAICompatibleAdapter("deepseek-chat", {
			apiKey: "sk-synthetic",
			baseURL: "https://api.example.test/v1",
			fetch: hangingFetch,
			maxRetries: 0,
			timeoutMs: 30,
		});

		const chunks = await collect(
			chat({
				adapter,
				debug: false,
				messages: [{ content: "hi", role: "user" }],
				threadId: "thread-timeout",
			}),
		);
		const errorChunk = chunks.find((chunk) => chunk.type === EventType.RUN_ERROR);
		expect(errorChunk).toBeDefined();
		expect(new OpenAIRequestTimeoutError(30, "response").message).toContain("30ms");
	});
});

describe("anthropic, gemini, fake, and model adapter port", () => {
	test("createAnthropicAdapter and createGeminiAdapter construct sanitized adapters", () => {
		const anthropic = createAnthropicAdapter("claude-sonnet-4-5", {
			apiKey: "sk-ant-synthetic",
			baseURL: "https://anthropic.example.test",
			timeoutMs: 5_000,
		});
		const gemini = createGeminiAdapter("gemini-2.5-flash", {
			apiKey: "gem-synthetic",
			baseURL: "https://gemini.example.test",
			timeoutMs: 5_000,
		});

		expect(anthropic.kind).toBe("text");
		expect(anthropic.model).toBe("claude-sonnet-4-5");
		expect(gemini.kind).toBe("text");
		expect(gemini.model).toBe("gemini-2.5-flash");
	});

	test("createFakeAdapter preserves live state across sanitized calls", async () => {
		const { adapter, sanitized } = createFakeAdapter({ model: "fake-chat" });
		adapter.setResponses([{ text: "first" }, { text: "second" }]);

		const first = await chat({
			adapter: sanitized,
			messages: [{ content: "one", role: "user" }],
			stream: false,
			threadId: "t-fake",
		});
		const second = await chat({
			adapter: sanitized,
			messages: [{ content: "two", role: "user" }],
			stream: false,
			threadId: "t-fake",
		});

		expect(first.text).toBe("first");
		expect(second.text).toBe("second");
		expect(adapter.state.callCount).toBe(2);
	});

	test("createTanStackModelAdapterPort resolves, caches, and attaches metadata and sanitizer", async () => {
		const { adapter: rawFake } = createFakeAdapter({ model: "custom-model" });
		rawFake.setResponses([{ text: "ok" }]);
		const ghostSource: AnyTextAdapter = {
			...rawFake,
			async *chatStream() {
				yield {
					model: "custom-model",
					timestamp: 1,
					toolCallId: "g-1",
					toolCallName: "",
					type: EventType.TOOL_CALL_START,
				} as unknown as StreamChunk;
				yield {
					messageId: "m-1",
					model: "custom-model",
					role: "assistant",
					timestamp: 2,
					type: EventType.TEXT_MESSAGE_START,
				} as unknown as StreamChunk;
				yield {
					delta: "clean",
					messageId: "m-1",
					model: "custom-model",
					timestamp: 3,
					type: EventType.TEXT_MESSAGE_CONTENT,
				} as unknown as StreamChunk;
				yield {
					messageId: "m-1",
					model: "custom-model",
					timestamp: 4,
					type: EventType.TEXT_MESSAGE_END,
				} as unknown as StreamChunk;
			},
		} as unknown as AnyTextAdapter;

		const dropped: string[] = [];
		const port = createTanStackModelAdapterPort({
			metadata: {
				custom: {
					"custom-model": {
						contextWindow: 128_000,
						maxOutputTokens: 8_192,
						supportsReasoning: false,
					},
				},
			},
			providers: {
				anthropic: { apiKey: "ant-key", kind: "anthropic" },
				custom: { adapter: ghostSource, kind: "custom" },
				deepseek: {
					apiKey: "ds-key",
					baseURL: "https://api.example.test/v1",
					kind: "openai-compatible",
				},
				gemini: { apiKey: "gem-key", kind: "gemini" },
			},
			sanitizer: {
				onDroppedGhostToolCall: (info) => dropped.push(info.reason),
			},
		});

		const first = await port.resolveAdapter({ modelId: "custom-model", providerId: "custom" });
		const second = await port.resolveAdapter({ modelId: "custom-model", providerId: "custom" });
		expect(first).toBe(second);
		expect(first.contextWindow).toBe(128_000);
		expect(first.maxOutputTokens).toBe(8_192);
		expect(first.supportsReasoning).toBe(false);

		const chunks = await collect(
			chat({
				adapter: first.adapter,
				debug: false,
				messages: [{ content: "hi", role: "user" }],
				threadId: "t-port",
			}),
		);
		expect(chunks.some((chunk) => chunk.type === EventType.TOOL_CALL_START)).toBe(false);
		expect(dropped).toEqual(["empty-tool-call-name"]);

		expect(
			(await port.resolveAdapter({ modelId: "deepseek-chat", providerId: "deepseek" })).providerId,
		).toBe("deepseek");
		expect(
			(await port.resolveAdapter({ modelId: "claude-sonnet-4-5", providerId: "anthropic" }))
				.providerId,
		).toBe("anthropic");
		expect(
			(await port.resolveAdapter({ modelId: "gemini-2.5-flash", providerId: "gemini" })).providerId,
		).toBe("gemini");
		await expect(port.resolveAdapter({ modelId: "x", providerId: "missing" })).rejects.toThrow(
			"Unknown model provider",
		);

		const directSanitized = await collect(
			chat({
				adapter: wrapAdapterWithStreamSanitizer(ghostSource, {
					onDroppedGhostToolCall: (info) => dropped.push(info.reason),
				}),
				debug: false,
				messages: [{ content: "hi", role: "user" }],
				threadId: "t-wrap",
			}),
		);
		expect(directSanitized.some((chunk) => chunk.type === EventType.TOOL_CALL_START)).toBe(false);
	});
});
