import { describe, expect, test } from "bun:test";
import { EventType, chat, toolDefinition, type AnyTool, type StreamChunk } from "@tanstack/ai";
import { InternalLogger } from "@tanstack/ai/adapter-internals";
import { BaseTextAdapter } from "@tanstack/ai/adapters";
import { z } from "zod";
import { resolveAcpProfiles, type ResolvedAcpProfile } from "./config.ts";
import type { AcpManagedClient, AcpSessionContext } from "./process-manager.ts";
import type { AcpClientHandlers, AcpPromptInput, AcpSessionUpdate } from "./protocol.ts";
import { AcpChunkStream } from "./acp-chunks.ts";
import { buildAcpPrompt, jsonSchemaOf } from "./acp-prompt.ts";
import { AcpTextAdapter, createAcpModelAdapterPort } from "./tanstack-adapter.ts";

function makeProfile(overrides: Record<string, unknown> = {}): ResolvedAcpProfile {
	const profiles = resolveAcpProfiles({
		profiles: [
			{
				command: process.execPath,
				enabled: true,
				id: "synthetic-acp",
				models: [
					{
						contextWindow: 64_000,
						enabled: true,
						id: "mock-model-1",
						maxOutputTokens: 4_096,
						name: "Mock Model 1",
						supportsImage: true,
						supportsReasoning: true,
						supportsTools: true,
					},
				],
				requestTimeoutMs: 5_000,
				toolBridgeMode: "prompt-json",
				...overrides,
			},
		],
	});
	const profile = profiles[0];
	if (profile === undefined) throw new Error("failed to build synthetic ACP profile");
	return profile;
}

describe("AcpTextAdapter & TanStack integration", () => {
	test("extends BaseTextAdapter and streams reasoning and text updates through chat()", async () => {
		const updates: AcpSessionUpdate[] = [
			{ sessionUpdate: "agent_thought_chunk", text: "thinking " },
			{ sessionUpdate: "agent_thought_chunk", text: "done" },
			{ sessionUpdate: "agent_message_chunk", text: "hello " },
			{ sessionUpdate: "agent_message_chunk", text: "world" },
		];
		const permissionOutcomes: string[] = [];

		const processManager = {
			withSession: async <T>(
				_profile: ResolvedAcpProfile,
				_options: unknown,
				run: (session: AcpSessionContext) => Promise<T>,
			): Promise<T> => {
				let currentHandlers: AcpClientHandlers | undefined;
				const client = {
					prompt: async (input: AcpPromptInput) => {
						const decision = await currentHandlers?.onPermissionRequest?.({
							options: [{ kind: "allow_once", name: "Allow once", optionId: "allow" }],
							sessionId: "sess-1",
							toolCall: { toolCallId: "tc-1" },
						});
						if (decision !== undefined) permissionOutcomes.push(decision.outcome);
						for (const update of updates) input.onUpdate?.(update);
						return { stopReason: "end_turn" };
					},
					setSessionHandlers: (_sessionId: string, handlers: AcpClientHandlers | undefined) => {
						currentHandlers = handlers;
					},
				} as unknown as AcpManagedClient;
				return await run({ client, sessionId: "sess-1" } as AcpSessionContext);
			},
		};

		const adapter = new AcpTextAdapter("mock-model-1", {
			processManager,
			profile: makeProfile(),
		});
		expect(adapter).toBeInstanceOf(BaseTextAdapter);
		expect(adapter.kind).toBe("text");
		expect(adapter.name).toBe("acp");
		expect(adapter.provider).toBe("acp");
		expect(adapter.inputModalities).toEqual(["text", "image"]);

		const result = await chat({
			adapter,
			messages: [{ content: "hi", role: "user" }],
			stream: false,
			systemPrompts: ["You are synthetic."],
			threadId: "thread-acp-1",
		});

		expect(result.text).toBe("hello world");
		expect(permissionOutcomes).toEqual(["cancelled"]);
		const reasoning = result.chunks
			.filter(
				(chunk): chunk is Extract<StreamChunk, { type: "REASONING_MESSAGE_CONTENT" }> =>
					chunk.type === EventType.REASONING_MESSAGE_CONTENT,
			)
			.map((chunk) => chunk.delta)
			.join("");
		expect(reasoning).toBe("thinking done");
	});

	test("prompt-json parses split tool_call markers and ignores nameless ghost calls", () => {
		const emitted: StreamChunk[] = [];
		const stream = new AcpChunkStream("run-1", "mock-model-1", (chunk) =>
			emitted.push(chunk as StreamChunk),
		);
		stream.runStarted("t-1");
		stream.update({ sessionUpdate: "agent_message_chunk", text: "Checking <too" }, true);
		stream.update(
			{
				sessionUpdate: "agent_message_chunk",
				text: 'l_call>{"name":"ping","arguments":{"x":1}}</tool_call>',
			},
			true,
		);
		stream.update(
			{
				sessionUpdate: "agent_message_chunk",
				text: '<tool_call>{"name":"   ","arguments":{}}</tool_call>',
			},
			true,
		);
		stream.finish(true);
		emitted.push(stream.runFinished("end_turn", "t-1") as StreamChunk);

		const toolStarts = emitted.filter((chunk) => chunk.type === EventType.TOOL_CALL_START);
		expect(toolStarts).toHaveLength(1);
		expect((toolStarts[0] as { toolCallName?: string }).toolCallName).toBe("ping");
		expect((emitted.at(-1) as { finishReason?: string }).finishReason).toBe("tool_calls");
	});

	test("mcp-bridge mode exposes TanStack tool schemas and captures tool calls", async () => {
		const echoTool = toolDefinition({
			description: "Echo synthetic value",
			inputSchema: z.object({ value: z.string() }),
			name: "echo",
		});

		let seenMcpUrl = "";
		let seenMcpToken = "";
		const processManager = {
			withSession: async <T>(
				_profile: ResolvedAcpProfile,
				options: { mcpServers?: readonly { env?: Record<string, string> }[] },
				run: (session: AcpSessionContext) => Promise<T>,
			): Promise<T> => {
				const server = options.mcpServers?.[0];
				seenMcpUrl = server?.env?.TSUKAIMA_ACP_MCP_URL ?? "";
				seenMcpToken = server?.env?.TSUKAIMA_ACP_MCP_TOKEN ?? "";
				const client = {
					prompt: async () => {
						const listRes = await fetch(seenMcpUrl, {
							body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
							headers: {
								authorization: `Bearer ${seenMcpToken}`,
								"content-type": "application/json",
							},
							method: "POST",
						});
						const listed = (await listRes.json()) as {
							result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
						};
						expect(listed.result.tools[0]?.name).toBe("echo");
						expect(listed.result.tools[0]?.inputSchema.type).toBe("object");

						const callRes = await fetch(seenMcpUrl, {
							body: JSON.stringify({
								id: 2,
								jsonrpc: "2.0",
								method: "tools/call",
								params: { arguments: { value: "pong" }, name: "echo" },
							}),
							headers: {
								authorization: `Bearer ${seenMcpToken}`,
								"content-type": "application/json",
							},
							method: "POST",
						});
						expect(callRes.status).toBe(200);
						return { stopReason: "end_turn" };
					},
				} as unknown as AcpManagedClient;
				return await run({ client, sessionId: "sess-mcp" } as AcpSessionContext);
			},
		};

		const adapter = new AcpTextAdapter("mock-model-1", {
			processManager,
			profile: makeProfile({ toolBridgeMode: "mcp-bridge" }),
		});

		const logger = new InternalLogger(
			{ debug() {}, error() {}, info() {}, warn() {} },
			{
				agentLoop: false,
				config: false,
				errors: false,
				middleware: false,
				output: false,
				provider: false,
				request: false,
				sandbox: false,
				tools: false,
			},
		);
		const chunks: StreamChunk[] = [];
		for await (const chunk of adapter.chatStream({
			logger,
			messages: [{ content: "call echo", role: "user" }],
			model: "mock-model-1",
			threadId: "thread-mcp",
			tools: [echoTool as AnyTool],
		})) {
			chunks.push(chunk as StreamChunk);
		}

		const starts = chunks.filter((chunk) => chunk.type === EventType.TOOL_CALL_START);
		expect(starts).toHaveLength(1);
		expect((starts[0] as { toolCallName?: string }).toolCallName).toBe("echo");
		const finished = chunks.at(-1) as { finishReason?: string };
		expect(finished.finishReason).toBe("tool_calls");
	});

	test("structuredOutput extracts JSON and createAcpModelAdapterPort caches metadata", async () => {
		const processManager = {
			withSession: async <T>(
				_profile: ResolvedAcpProfile,
				_options: unknown,
				run: (session: AcpSessionContext) => Promise<T>,
			): Promise<T> => {
				const client = {
					prompt: async (input: AcpPromptInput) => {
						input.onUpdate?.({
							sessionUpdate: "agent_message_chunk",
							text: 'Here is the JSON:\n{"ok":true,"count":2}',
						});
						return { stopReason: "end_turn" };
					},
				} as unknown as AcpManagedClient;
				return await run({ client, sessionId: "sess-json" } as AcpSessionContext);
			},
		};

		const profile = makeProfile();
		const port = createAcpModelAdapterPort({
			processManager,
			profiles: [profile],
		});
		const first = await port.resolveAdapter({
			modelId: "mock-model-1",
			providerId: profile.providerId,
		});
		const second = await port.resolveAdapter({
			modelId: "mock-model-1",
			providerId: profile.providerId,
		});
		expect(first).toBe(second);
		expect(first.contextWindow).toBe(64_000);
		expect(first.maxOutputTokens).toBe(4_096);
		expect(first.supportsReasoning).toBe(true);

		const structured = await chat({
			adapter: first.adapter,
			debug: false,
			messages: [{ content: "return json", role: "user" }],
			outputSchema: z.object({ count: z.number(), ok: z.boolean() }),
			threadId: "thread-structured",
		});
		expect(structured).toEqual({ count: 2, ok: true });
	});

	test("buildAcpPrompt attaches images only when supported and converts Zod schemas", () => {
		const tool = toolDefinition({
			description: "Lookup",
			inputSchema: z.object({ id: z.string() }),
			name: "lookup",
		});
		expect(jsonSchemaOf(tool as AnyTool).type).toBe("object");

		const blocks = buildAcpPrompt({
			images: true,
			messages: [
				{
					content: [
						{ content: "see image", type: "text" },
						{ source: { mimeType: "image/png", type: "data", value: "AQID" }, type: "image" },
					],
					role: "user",
				},
			],
			promptJson: true,
			systemPrompts: ["System note"],
			tools: [tool as AnyTool],
		});
		expect(blocks).toHaveLength(2);
		expect(blocks[0]?.type).toBe("text");
		expect(blocks[1]).toEqual({ data: "AQID", mimeType: "image/png", type: "image" });
	});
});
