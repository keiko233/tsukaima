import type { AnyTool, ModelMessage } from "@tanstack/ai";
import type { AcpContentBlock } from "./protocol.ts";

const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";

/**
 * ACP prompt blocks for one TanStack AI request.
 *
 * TanStack keeps system prompts outside the message list while ACP has no system role, so the
 * prompts lead the prompt text. Assistant tool calls and tool results are rendered as text: ACP
 * agents own their own tool execution, and the bridge only announces the calls the host must run.
 */
export function buildAcpPrompt(input: {
	readonly images: boolean;
	readonly messages: readonly ModelMessage[];
	readonly promptJson: boolean;
	readonly systemPrompts: readonly string[];
	readonly tools: readonly AnyTool[];
}): readonly AcpContentBlock[] {
	const rendered = renderMessages(input.messages);
	const text = joinText(rendered.text, input.promptJson ? promptJsonInstructions(input.tools) : "");
	const system = input.systemPrompts.filter((entry) => entry.trim().length > 0).join("\n\n");
	const prompt: AcpContentBlock[] = [];
	const head = joinText(system, text);
	if (head.length > 0) prompt.push({ text: head, type: "text" });
	if (input.images) {
		for (const image of rendered.images) {
			prompt.push({ data: image.data, mimeType: image.mimeType, type: "image" });
		}
	}
	if (prompt.length === 0) prompt.push({ text: "", type: "text" });
	return prompt;
}

/** The tool-call block the agent is asked to emit when it cannot see an MCP tool server. */
export function promptJsonInstructions(tools: readonly AnyTool[]): string {
	if (tools.length === 0) return "";
	const definitions = tools
		.map((tool) =>
			[
				`Tool: ${tool.name}`,
				`Description: ${tool.description}`,
				`Parameters JSON Schema: ${JSON.stringify(jsonSchemaOf(tool))}`,
			].join("\n"),
		)
		.join("\n\n");
	return [
		"Tool use is available.",
		`To call a tool, emit a single block in this exact form, with valid JSON:`,
		`${TOOL_CALL_OPEN}{"name":"tool_name","arguments":{...}}${TOOL_CALL_CLOSE}`,
		"Use one block per tool call and do not wrap it in Markdown fences.",
		definitions,
	].join("\n\n");
}

/**
 * JSON Schema for an ACP tool declaration.
 *
 * `Tool.inputSchema` is either a plain JSON Schema object or a Standard JSON Schema (Zod and
 * friends). The Standard form carries a `jsonSchema.input` converter, which is what the TanStack
 * engine itself uses when it builds a provider request.
 */
export function jsonSchemaOf(tool: AnyTool): Record<string, unknown> {
	const schema = tool.inputSchema as unknown;
	if (schema === undefined || schema === null) return { properties: {}, type: "object" };
	if (typeof schema === "object" && "type" in (schema as Record<string, unknown>)) {
		return schema as Record<string, unknown>;
	}
	const standard = (
		schema as { "~standard"?: { jsonSchema?: { input?: (options: unknown) => unknown } } }
	)["~standard"];
	const convert = standard?.jsonSchema?.input;
	if (typeof convert === "function") {
		try {
			return convert({ target: "draft-2020-12" }) as Record<string, unknown>;
		} catch {
			return { properties: {}, type: "object" };
		}
	}
	return { properties: {}, type: "object" };
}

interface Rendered {
	readonly images: readonly { readonly data: string; readonly mimeType: string }[];
	readonly text: string;
}

function renderMessages(messages: readonly ModelMessage[]): Rendered {
	const parts: string[] = [];
	const images: { data: string; mimeType: string }[] = [];
	for (const message of messages) {
		const text = messageText(message, images);
		if (text.length > 0) parts.push(`[${message.role}]\n${text}`);
	}
	return { images, text: parts.join("\n\n") };
}

function messageText(message: ModelMessage, images: { data: string; mimeType: string }[]): string {
	const segments: string[] = [];
	const content = message.content;
	if (typeof content === "string") {
		if (content.trim().length > 0) segments.push(content);
	} else if (Array.isArray(content)) {
		for (const part of content) {
			if (part.type === "text") {
				if (part.content.trim().length > 0) segments.push(part.content);
				continue;
			}
			const source = (part as { source?: { type?: string; value?: string; mimeType?: string } })
				.source;
			const value = source?.value;
			if (part.type === "image" && typeof value === "string" && source?.type === "data") {
				images.push({ data: value, mimeType: source.mimeType ?? "image/png" });
				segments.push(`[image ${source.mimeType ?? "image/png"} attached]`);
				continue;
			}
			segments.push(`[${part.type}]`);
		}
	}
	for (const call of message.toolCalls ?? []) {
		segments.push(`[tool call ${call.function.name}]\n${call.function.arguments}`);
	}
	if (message.toolCallId !== undefined && segments.length === 0) {
		segments.push(`[tool result ${message.toolCallId}]`);
	}
	return segments.join("\n");
}

function joinText(left: string, right: string): string {
	if (left.length === 0) return right;
	if (right.length === 0) return left;
	return `${left}\n\n${right}`;
}
