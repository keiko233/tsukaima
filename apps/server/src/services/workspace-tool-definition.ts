import { toolDefinition, type AnyTool, type JSONSchema } from "@tanstack/ai";
import type { TObject } from "typebox";
import { record } from "../records.ts";

/**
 * Build a native workspace tool. The runner hands these straight to the TanStack agent loop,
 * which advertises `inputSchema` to the model and calls `execute(args, context)`; any other
 * shape type-checks as `AnyTool` but reaches the model without parameters.
 */
export function defineWorkspaceTool(definition: {
	readonly description: string;
	readonly execute: (args: Record<string, unknown>) => Promise<unknown>;
	readonly inputSchema: TObject;
	readonly name: string;
}): AnyTool {
	return toolDefinition({
		description: definition.description,
		inputSchema: definition.inputSchema as unknown as JSONSchema,
		name: definition.name,
	}).server(async (args) => await definition.execute(record(args))) as unknown as AnyTool;
}
