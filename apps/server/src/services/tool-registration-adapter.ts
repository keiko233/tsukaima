import type { DurableToolRegistration } from "@tsukaima/core";

export type AdaptedToolSurface = "chat" | "coding" | "both";

export interface AdaptedToolContentPart {
	readonly [key: string]: unknown;
	readonly text?: string | undefined;
	readonly type: string;
}

export interface AdaptedToolResult {
	readonly content: readonly AdaptedToolContentPart[];
	readonly isError?: boolean | undefined;
}

export interface AdaptedToolExecutionContext {
	readonly callId?: string | undefined;
	readonly conversationId: string;
	readonly signal?: AbortSignal | undefined;
}

export interface AdaptedToolDefinition {
	readonly description: string;
	readonly execute: (
		rawArgs: Record<string, unknown>,
		ctx: AdaptedToolExecutionContext,
	) => Promise<AdaptedToolResult> | AdaptedToolResult;
	readonly name: string;
	readonly parameters: Record<string, unknown>;
}

export interface AdaptedToolInput {
	/** Offer the tool through `tool_search` instead of sending its schema with every request. */
	readonly deferred?: boolean | undefined;
	readonly name: string;
	readonly surface?: AdaptedToolSurface | undefined;
	readonly tool: AdaptedToolDefinition;
}

/**
 * Bridges the nested `{ name, surface, tool: { description, parameters, execute } }` tool shape
 * used by the consolidated admin/subagent/code-run tools onto the flat `DurableToolRegistration`
 * contract consumed by the harness, mapping the legacy `content` result blocks to `output`.
 */
export function adaptDurableToolRegistration(input: AdaptedToolInput): DurableToolRegistration {
	const { tool } = input;
	return {
		...(input.deferred === undefined ? {} : { deferred: input.deferred }),
		...(input.surface === undefined ? {} : { surface: input.surface }),
		description: tool.description,
		async execute(args, api, context) {
			const signal =
				typeof context === "object" &&
				context !== null &&
				"signal" in context &&
				context.signal instanceof AbortSignal
					? context.signal
					: undefined;
			const result = await tool.execute(args, {
				callId: api.callId,
				conversationId: String(api.conversationId),
				...(signal === undefined ? {} : { signal }),
			});
			return result.isError === undefined
				? { output: result.content }
				: { isError: result.isError, output: result.content };
		},
		name: input.name,
		parameters: tool.parameters,
	};
}
