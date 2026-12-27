import { createHash } from "node:crypto";
import {
	visualServoDragResultSchema,
	type DeviceActionStep,
	type DeviceObservationResult,
	type DeviceTargetDescriptor,
	type NormalizedPoint1k,
	type VisualServoDragRequest,
} from "@tsukaima/contracts";
import type { PluginContext, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import { DEVICE_SERVO_DRAG_TOOL } from "../manifest.ts";
import { decodePngToRgba, type RgbaSurface } from "../som-renderer.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";

export const SERVO_TOOL_PARAMETERS = {
	properties: {
		engageMoveDelta: { type: "object" },
		excludeHudBands: { type: "object" },
		holdBeforeReleaseMs: { maximum: 2_000, minimum: 0, type: "integer" },
		inputKind: { enum: ["touch", "pointer"], type: "string" },
		minConfidence: { maximum: 0.98, minimum: 0.2, type: "number" },
		moveDurationMs: { maximum: 2_000, minimum: 20, type: "integer" },
		observeAfter: { type: "boolean" },
		postDropFlick: { type: "object" },
		searchRadius1k: { maximum: 220, minimum: 15, type: "integer" },
		start: { type: "object" },
		targetBeforeTilt: { type: "object" },
		targetId: { type: "string" },
		tiltQuiescence: { type: "object" },
		yieldOnHumanInput: { type: "boolean" },
	},
	required: ["start", "targetBeforeTilt"],
	type: "object",
} as const;

export const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

export const sha256Hex = (value: string): string =>
	createHash("sha256").update(value).digest("hex");

export const clamp1k = (v: number): number => Math.min(1_000, Math.max(0, Math.round(v)));

export const decodePngFrame = (
	frame: DeviceObservationResult["frame"] | undefined,
): RgbaSurface | undefined =>
	frame?.mimeType === "image/png"
		? decodePngToRgba(new Uint8Array(Buffer.from(frame.base64Data, "base64")))
		: undefined;

export const resolveServoStepKind = (
	requested: "touch" | "pointer" | undefined,
	target: DeviceTargetDescriptor,
): "touch" | "pointer" =>
	requested ??
	(target.platform === "android" ||
	(target.capabilities.includes("touch") && !target.capabilities.includes("pointer"))
		? "touch"
		: "pointer");

export function computeServoEngagePoint(
	start: NormalizedPoint1k,
	target: NormalizedPoint1k,
	explicitDelta?: { readonly dx: number; readonly dy: number },
): NormalizedPoint1k {
	if (explicitDelta !== undefined) {
		return { x: clamp1k(start.x + explicitDelta.dx), y: clamp1k(start.y + explicitDelta.dy) };
	}
	const dx = target.x - start.x;
	const dy = target.y - start.y;
	const dist = Math.hypot(dx, dy);
	if (dist < 1e-3) return { x: start.x, y: start.y };
	const stepLen = Math.min(32, Math.max(12, Math.round(dist * 0.12)));
	return {
		x: clamp1k(start.x + (dx / dist) * stepLen),
		y: clamp1k(start.y + (dy / dist) * stepLen),
	};
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (ms <= 0) return Promise.resolve(!(signal?.aborted ?? false));
	return new Promise<boolean>((resolve) => {
		if (signal?.aborted) {
			resolve(false);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function recordServoAudit(
	context: PluginContext,
	invocation: ToolInvocationContext,
	result: "ok" | "denied" | "failed",
	targetId: string,
	reason?: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	try {
		await context.audit?.record({
			action: DEVICE_SERVO_DRAG_TOOL,
			...(invocation.senderPlatformId === undefined
				? {}
				: { actorId: invocation.senderPlatformId }),
			actorKind: invocation.senderPlatformId === undefined ? "agent" : "user",
			...(payload === undefined ? {} : { payload }),
			...(reason === undefined ? {} : { reason }),
			result,
			targetId,
			targetKind: "device",
		});
	} catch {}
}

export function failServoResult(
	req: VisualServoDragRequest,
	targetId: string,
	error: string,
	extra?: Record<string, unknown>,
): ToolResult {
	return jsonText(
		visualServoDragResultSchema.parse({
			error,
			ok: false,
			targetBeforeTilt: req.targetBeforeTilt,
			targetId,
			...extra,
		}),
	);
}

/**
 * Dead-man's-switch release sent WITHOUT an aborted signal so a virtual touch or
 * pointer button is never left permanently stuck down on abort or mid-hold error.
 */
export async function releasePointerAtStart(
	gateway: DeviceGatewayService,
	targetId: string,
	stepKind: "touch" | "pointer",
	start: NormalizedPoint1k,
): Promise<void> {
	const upOnly: DeviceActionStep = { action: "up", kind: stepKind, x: start.x, y: start.y };
	const fallbackUp = async () => {
		try {
			await gateway.act({
				observeAfter: false,
				settleMs: 0,
				steps: [upOnly],
				targetId,
				yieldOnHumanInput: false,
			});
		} catch {}
	};
	try {
		const res = await gateway.act({
			observeAfter: false,
			settleMs: 0,
			steps: [{ action: "move", kind: stepKind, x: start.x, y: start.y }, upOnly],
			targetId,
			yieldOnHumanInput: false,
		});
		if (!res.ok && res.completedSteps < 2) await fallbackUp();
	} catch {
		await fallbackUp();
	}
}
