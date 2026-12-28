import { ORPCError } from "@orpc/server";
import { PromptConflictError } from "../services/prompts.ts";

export async function updatePrompt<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof PromptConflictError) {
			throw new ORPCError("CONFLICT", { message: error.message });
		}
		throw error;
	}
}
