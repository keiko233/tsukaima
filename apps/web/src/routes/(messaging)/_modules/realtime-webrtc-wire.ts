export type RealtimeWireDict = Record<string, unknown>;
export type RealtimeWireDeferred = ReturnType<typeof createDeferred>;
export type RealtimeWireFunctionResult = { readonly isError: boolean; readonly result: unknown };

export function createDeferred() {
	let resolve!: () => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<void>((res, rej) => ((resolve = () => res()), (reject = rej)));
	void promise.catch(() => {});
	return { promise, reject, resolve };
}

export function isRecord(value: unknown): value is RealtimeWireDict {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function safeCall(task: () => void): void {
	try {
		task();
	} catch {}
}

export function decodeWireMessage(data: unknown): string | undefined {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
	return undefined;
}

export function parseWireArguments(value: unknown): RealtimeWireDict {
	try {
		const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function normalizeWireResult(value: unknown): RealtimeWireFunctionResult {
	if (isRecord(value) && typeof value.isError === "boolean" && "result" in value) {
		return { isError: value.isError, result: value.result };
	}
	return { isError: false, result: value };
}

export function parseWireEvent(text: string): RealtimeWireDict | undefined {
	try {
		const payload: unknown = JSON.parse(text);
		return isRecord(payload) ? payload : undefined;
	} catch {
		return undefined;
	}
}

export function buildWireErrorResult(error: unknown): RealtimeWireFunctionResult {
	const record = isRecord(error) ? error : {};
	let reason = typeof error === "string" ? error : "Function call failed";
	if (typeof record.reason === "string") reason = record.reason;
	else if (typeof record.message === "string") reason = record.message;
	const code = typeof record.code === "string" ? record.code : "TOOL_INVOKE_FAILED";
	return { isError: true, result: { aborted: true, code, reason } };
}
