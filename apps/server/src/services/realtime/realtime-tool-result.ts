export interface RealtimeToolFunctionResult {
	readonly call_id: string;
	readonly event_type: "function_result";
	readonly is_error: boolean;
	readonly name: string;
	readonly result: unknown;
}

export function realtimeErrorMessage(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return (text.length === 0 ? "unknown_error" : text).slice(0, 512);
}

export function buildRealtimeToolErrorResult(input: {
	readonly callId: string;
	readonly code: string;
	readonly name: string;
	readonly reason: string;
}): RealtimeToolFunctionResult {
	return {
		call_id: input.callId,
		event_type: "function_result",
		is_error: true,
		name: input.name,
		result: {
			aborted: true,
			code: input.code,
			reason: input.reason.slice(0, 512),
		},
	};
}
