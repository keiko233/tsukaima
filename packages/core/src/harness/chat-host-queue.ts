import type { HarnessSession } from "@tanstack/ai-harness";

export interface WaitingInputSummary {
	readonly delivery: "queue" | "steer";
	readonly id: string;
	readonly text: string;
}

export async function listSessionWaitingInputs(
	openSession: (conversationId: string) => Promise<HarnessSession>,
	conversationId: string,
): Promise<readonly WaitingInputSummary[]> {
	const session = await openSession(conversationId).catch(() => undefined);
	if (session === undefined) return [];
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
	conversationId: string,
	inputId: string,
	onQueueChanged?: (conversationId: string) => void,
): Promise<"cancelled" | "already_started" | "not_found"> {
	const session = await openSession(conversationId).catch(() => undefined);
	if (session === undefined) return "not_found";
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
	conversationId: string,
	inputId: string,
	onQueueChanged?: (conversationId: string) => void,
): Promise<"promoted" | "already_started" | "not_found"> {
	const session = await openSession(conversationId).catch(() => undefined);
	if (session === undefined) return "not_found";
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
