import {
	normalizedBoundsSchema,
	type NormalizedBounds,
	type RealtimePendingApproval,
} from "@tsukaima/contracts";
import type { CaptionEvent } from "./rolling-captions";

export const REALTIME_COPILOT_APPROVAL_ARM_DELAY_MS = 400;
export const REALTIME_COPILOT_APPROVAL_TTL_MS = 15_000;
export const REALTIME_COPILOT_BEACON_STOP_PATH = "/api/realtime/beacon-stop";

export type RealtimeCopilotStatus =
	| "idle"
	| "starting"
	| "connecting"
	| "live"
	| "reconnecting"
	| "stopping"
	| "stopped"
	| "error";

export type RealtimeCopilotErrorKey =
	| "approval"
	| "connection"
	| "generic"
	| "mic"
	| "session"
	| "target";

export type RealtimeApprovalDecision = "approve" | "deny";

export interface RealtimeApprovalArmState {
	readonly approvalId: string;
	readonly armedAtMs: number;
	readonly expiresAtMs: number;
	readonly mountedAtMs: number;
}

export interface RealtimeApprovalControlState {
	readonly approveDisabled: boolean;
	readonly arming: boolean;
	readonly denyDisabled: boolean;
	readonly expired: boolean;
	readonly ready: boolean;
}

export interface RealtimeApprovalDeadlineDelays {
	readonly armInMs: number | undefined;
	readonly expireInMs: number | undefined;
}

export function isRealtimeHardwareUnavailableReason(reason: unknown): boolean {
	return reason === "TARGET_UNAVAILABLE" || reason === "FRAME_UNAVAILABLE";
}

export function classifyRealtimeCreateError(error: unknown): "session" | "target" {
	const record = asRecord(error);
	const code = typeof record?.code === "string" ? record.code : "";
	const status = typeof record?.status === "number" ? record.status : 0;
	const message =
		typeof record?.message === "string"
			? record.message
			: error instanceof Error
				? error.message
				: "";
	if (
		code === "BAD_REQUEST" ||
		status === 400 ||
		/device target|target_unavailable/iu.test(message)
	) {
		return "target";
	}
	return "session";
}

function approvalExpiryMs(expiresAt: string, mountedAtMs: number, ttlMs: number): number {
	const parsed = Date.parse(expiresAt);
	const fallback = mountedAtMs + ttlMs;
	return Number.isFinite(parsed) ? Math.min(parsed, fallback) : fallback;
}

export function createRealtimeApprovalArmState(
	approval: Pick<RealtimePendingApproval, "approvalId" | "expiresAt">,
	nowMs: number,
	armDelayMs = REALTIME_COPILOT_APPROVAL_ARM_DELAY_MS,
	ttlMs = REALTIME_COPILOT_APPROVAL_TTL_MS,
): RealtimeApprovalArmState {
	return {
		approvalId: approval.approvalId,
		armedAtMs: nowMs + Math.max(0, armDelayMs),
		expiresAtMs: approvalExpiryMs(approval.expiresAt, nowMs, ttlMs),
		mountedAtMs: nowMs,
	};
}

export function reconcileRealtimeApprovalArmState(
	previous: RealtimeApprovalArmState | null,
	approval: Pick<RealtimePendingApproval, "approvalId" | "expiresAt"> | null,
	nowMs: number,
): RealtimeApprovalArmState | null {
	if (approval === null) return null;
	if (previous?.approvalId === approval.approvalId) return previous;
	return createRealtimeApprovalArmState(approval, nowMs);
}

export function evaluateRealtimeApprovalControl(
	arm: RealtimeApprovalArmState | null,
	nowMs: number,
	resolving = false,
): RealtimeApprovalControlState {
	if (arm === null) {
		return {
			approveDisabled: true,
			arming: false,
			denyDisabled: true,
			expired: false,
			ready: false,
		};
	}
	const expired = nowMs >= arm.expiresAtMs;
	const arming = !expired && nowMs < arm.armedAtMs;
	const ready = !expired && !arming && !resolving;
	return {
		approveDisabled: !ready,
		arming,
		denyDisabled: expired || resolving,
		expired,
		ready,
	};
}

export function realtimeApprovalDeadlineDelays(
	arm: RealtimeApprovalArmState | null,
	nowMs: number,
): RealtimeApprovalDeadlineDelays {
	if (arm === null) return { armInMs: undefined, expireInMs: undefined };
	const armInMs = arm.armedAtMs > nowMs ? arm.armedAtMs - nowMs : undefined;
	const expireInMs = arm.expiresAtMs > nowMs ? arm.expiresAtMs - nowMs : undefined;
	return { armInMs, expireInMs };
}

export interface RealtimeBeaconPayload {
	readonly realtimeSessionId: string;
	readonly teardownToken: string;
}

export interface RealtimeBeaconRequest {
	readonly blob: Blob;
	readonly body: string;
	readonly url: string;
}

export interface RealtimeBeaconTarget {
	sendBeacon(url: string, data: Blob): boolean;
}

export function buildRealtimeBeaconBody(payload: RealtimeBeaconPayload): string {
	return JSON.stringify({
		realtimeSessionId: payload.realtimeSessionId,
		teardownToken: payload.teardownToken,
	});
}

export function buildRealtimeBeaconRequest(payload: RealtimeBeaconPayload): RealtimeBeaconRequest {
	const body = buildRealtimeBeaconBody(payload);
	return {
		blob: new Blob([body], { type: "text/plain" }),
		body,
		url: REALTIME_COPILOT_BEACON_STOP_PATH,
	};
}

export function sendRealtimeBeacon(
	target: RealtimeBeaconTarget | undefined,
	payload: RealtimeBeaconPayload,
): boolean {
	if (target === undefined) return false;
	const request = buildRealtimeBeaconRequest(payload);
	try {
		return target.sendBeacon(request.url, request.blob);
	} catch {
		return false;
	}
}

export function decodeRealtimeBase64(value: string): Uint8Array | null {
	if (typeof atob !== "function") return null;
	try {
		const binary = atob(value);
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) {
			bytes[index] = binary.charCodeAt(index);
		}
		return bytes;
	} catch {
		return null;
	}
}

export type RealtimeZoomHint =
	| { readonly reset: true }
	| { readonly roi: NormalizedBounds; readonly reset?: never };

export function parseRealtimeZoomHint(result: Record<string, unknown>): RealtimeZoomHint | null {
	const zoom = result.zoom;
	if (typeof zoom !== "object" || zoom === null || Array.isArray(zoom)) return null;
	const record = zoom as Record<string, unknown>;
	if (record.reset === true) return { reset: true };
	const roi = normalizedBoundsSchema.safeParse(record.roi);
	return roi.success ? { roi: roi.data } : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function textOf(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	const record = asRecord(value);
	return typeof record?.text === "string" ? record.text : undefined;
}

function firstString(...values: readonly unknown[]): string | undefined {
	return values.find((value): value is string => typeof value === "string");
}

function isCaptionEventType(type: string): boolean {
	return (
		type.includes("transcript") ||
		type.includes("transcription") ||
		type.includes("caption") ||
		type === "text" ||
		/\.text\.(?:delta|done|final|partial)$/u.test(type)
	);
}

function captionSource(type: string, record: Record<string, unknown>): CaptionEvent["source"] {
	const explicit = firstString(record.source, record.speaker, record.role)?.toLowerCase();
	if (explicit === "user" || explicit === "input" || explicit === "operator") return "user";
	if (explicit === "model" || explicit === "output" || explicit === "assistant") return "model";
	return type.includes("input") || type.includes("user") ? "user" : "model";
}

function transcriptionCaption(
	value: unknown,
	source: CaptionEvent["source"],
	interim: boolean,
): CaptionEvent | null {
	const text = textOf(value)?.trim();
	return text ? { interim, source, text } : null;
}

export function parseRealtimeCaptionEvent(event: Record<string, unknown>): CaptionEvent | null {
	const type = firstString(event.event_type, event.type)?.toLowerCase() ?? "";
	const serverContent = asRecord(event.server_content) ?? asRecord(event.serverContent);
	if (serverContent !== undefined) {
		const nested =
			transcriptionCaption(
				serverContent.interim_input_transcription ?? serverContent.interimInputTranscription,
				"user",
				true,
			) ??
			transcriptionCaption(
				serverContent.interim_output_transcription ?? serverContent.interimOutputTranscription,
				"model",
				true,
			) ??
			transcriptionCaption(
				serverContent.input_transcription ?? serverContent.inputTranscription,
				"user",
				false,
			) ??
			transcriptionCaption(
				serverContent.output_transcription ?? serverContent.outputTranscription,
				"model",
				false,
			);
		if (nested !== null) return nested;
	}
	if (!isCaptionEventType(type)) return null;
	const text =
		textOf(event.text)?.trim() ??
		textOf(event.delta)?.trim() ??
		textOf(event.transcript)?.trim() ??
		textOf(event.transcription)?.trim();
	if (!text) return null;
	const finalFlag = event.final ?? event.is_final ?? event.isFinal;
	const explicitInterim = event.interim;
	const cancelled = serverContent?.turn_complete === true || serverContent?.turnComplete === true;
	const interim =
		typeof explicitInterim === "boolean"
			? explicitInterim
			: typeof finalFlag === "boolean"
				? !finalFlag
				: type.includes("delta") || type.includes("partial") || type.includes("interim")
					? !cancelled
					: false;
	return { interim, source: captionSource(type, event), text };
}
