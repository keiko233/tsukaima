import type { HarnessSession } from "@tanstack/ai-harness";

export interface WaitingInputSummary {
	readonly delivery: "queue" | "steer";
	readonly id: string;
	readonly text: string;
}

export type SessionQueueLookup = (conversationId: string) => Promise<boolean>;

export async function listSessionWaitingInputs(
	openSession: (conversationId: string) => Promise<HarnessSession>,
	conversationExists: SessionQueueLookup,
	conversationId: string,
): Promise<readonly WaitingInputSummary[]> {
	if (!(await conversationExists(conversationId))) return [];
	const session = await openSession(conversationId);
	return session.waitingInputs().map((entry) => ({
		delivery: entry.delivery,
		id: entry.inputId,
		text:
			typeof entry.message === "string"
				? entry.message
				: entry.message
						.filter((part): part is { content: string; type: "text" } => part.type === "text")
						.map((part) => part.content)
						.join("\n"),
	}));
}

export async function cancelSessionWaitingInput(
	openSession: (conversationId: string) => Promise<HarnessSession>,
	conversationExists: SessionQueueLookup,
	conversationId: string,
	inputId: string,
	onQueueChanged?: (conversationId: string) => void,
): Promise<"cancelled" | "already_started" | "not_found"> {
	if (!(await conversationExists(conversationId))) return "not_found";
	const session = await openSession(conversationId);
	const receipt = await session.cancelInput({ inputId });
	if (receipt.status === "accepted") {
		onQueueChanged?.(conversationId);
		return "cancelled";
	}
	if (receipt.status === "rejected" && receipt.reason === "not_waiting") {
		return "already_started";
	}
	return "not_found";
}

export async function promoteSessionWaitingInput(
	openSession: (conversationId: string) => Promise<HarnessSession>,
	conversationExists: SessionQueueLookup,
	conversationId: string,
	inputId: string,
	onQueueChanged?: (conversationId: string) => void,
): Promise<"promoted" | "already_started" | "not_found"> {
	if (!(await conversationExists(conversationId))) return "not_found";
	const session = await openSession(conversationId);
	const receipt = await session.changeInputDelivery({ delivery: "steer", inputId });
	if (receipt.status === "accepted") {
		onQueueChanged?.(conversationId);
		return "promoted";
	}
	if (receipt.status === "rejected" && receipt.reason === "not_waiting") {
		return "already_started";
	}
	return "not_found";
}
