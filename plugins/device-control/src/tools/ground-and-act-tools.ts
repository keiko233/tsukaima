import { createHash } from "node:crypto";
import {
	groundAndActRequestSchema,
	groundAndActResultSchema,
	type DeviceObservationResult,
} from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import {
	resolveCloudPrecisionGrounding,
	type CloudPrecisionGroundingPorts,
	type FullResFrameInput,
} from "../cloud-precision-grounding.ts";
import { CrossStepTaintFence } from "../cross-step-taint-fence.ts";
import { DEVICE_GROUND_AND_ACT_MODEL_NAME, DEVICE_GROUND_AND_ACT_TOOL } from "../manifest.ts";
import { formatCompactUiTree, ingestObservationResult } from "../media-ingest.ts";
import {
	evaluateCallerAuthorization,
	evaluateHumanYieldFence,
	evaluateStepIntentFence,
	evaluateTargetAppFence,
	type PolicyFenceDecision,
} from "../policy-fence.ts";
import { verifyPostActionEffect } from "../post-action-verifier.ts";
import { computeUiTreeDiff, waitForUiQuiescence } from "../ui-quiescence.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";
import { buildGroundingPorts, compileGroundedStep, groundingMeta } from "./ground-and-act-ports.ts";

export interface RegisterGroundAndActToolOptions {
	readonly cloudGroundingPorts?: CloudPrecisionGroundingPorts | undefined;
	readonly taintFence?: CrossStepTaintFence | undefined;
}

const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});
const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const compactTreeFor = (obs: DeviceObservationResult): string | undefined =>
	obs.compactTree ?? (obs.uiNodes ? formatCompactUiTree(obs.uiNodes) : undefined);

async function recordAudit(
	context: PluginContext,
	invocation: ToolInvocationContext,
	result: "ok" | "denied" | "failed",
	targetId: string | undefined,
	reason?: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	try {
		await context.audit?.record({
			action: DEVICE_GROUND_AND_ACT_TOOL,
			...(invocation.senderPlatformId === undefined
				? {}
				: { actorId: invocation.senderPlatformId }),
			actorKind: invocation.senderPlatformId === undefined ? "agent" : "user",
			...(payload === undefined ? {} : { payload }),
			...(reason === undefined ? {} : { reason }),
			result,
			...(targetId === undefined ? {} : { targetId }),
			targetKind: "device",
		});
	} catch {}
}

async function denyPolicy(
	context: PluginContext,
	invocation: ToolInvocationContext,
	targetId: string,
	check: Extract<PolicyFenceDecision, { readonly allowed: false }>,
): Promise<ToolResult> {
	await recordAudit(
		context,
		invocation,
		"denied",
		targetId,
		check.reason,
		check.detail === undefined ? undefined : { detail: check.detail },
	);
	return jsonText({
		...(check.detail ? { detail: check.detail } : {}),
		error: check.reason ?? "policy_denied",
		ok: false,
		targetId,
	});
}

export function registerDeviceGroundAndActTool(
	context: PluginContext,
	gateway: DeviceGatewayService,
	options?: RegisterGroundAndActToolOptions,
): void {
	const taintFence = options?.taintFence ?? new CrossStepTaintFence();
	const tool: PluginTool = {
		description:
			"Ground a UI element by description on a native full-res frame (Gemini Computer Use primary or 2-stage VLM ROI zoom fallback), execute the resolved [0, 1000] action, and optionally wait for UI quiescence with an incremental A11y diff and post-action verification verdict.",
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			let targets = gateway.listTargets();
			if (targets.length === 0) {
				await gateway.refreshLocalProviders();
				targets = gateway.listTargets();
			}
			const targetId =
				typeof input.targetId === "string" && input.targetId.trim().length > 0
					? input.targetId.trim()
					: targets.length === 1
						? targets[0]?.targetId
						: undefined;
			if (targetId === undefined) {
				return jsonText({
					availableTargets: targets.map((t) => t.targetId),
					error: targets.length === 0 ? "no_devices_connected" : "target_id_required",
				});
			}
			const located = gateway.findTarget(targetId);
			if (located === null) return jsonText({ error: `target_not_found:${targetId}` });
			const parsed = groundAndActRequestSchema.safeParse({ ...input, targetId });
			if (!parsed.success) {
				return jsonText({ error: "invalid_ground_and_act_request", issues: parsed.error.issues });
			}

			const sessionId = invocation.conversationId ?? invocation.senderPlatformId ?? "default";
			const preChecks = [
				evaluateCallerAuthorization(invocation, gateway.config, false),
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
				taintFence.evaluateSink({
					actionKind: "ground_and_act",
					sessionId,
					targetDescription: parsed.data.targetDescription,
				}),
			];
			for (const check of preChecks) {
				if (!check.allowed) return denyPolicy(context, invocation, targetId, check);
			}

			try {
				const observeReq = (fastCapture: boolean) => ({
					fastCapture,
					includeFrame: true,
					includeUiTree: parsed.data.includeA11yDiff,
					maxUiNodes: 80,
					somGrid: false,
					targetId,
				});
				const beforeObs = await gateway.observe(observeReq(false), invocation.signal);
				const beforeTree = compactTreeFor(beforeObs);
				taintFence.observeSurface({
					activeApp: beforeObs.activeApp,
					compactTree: beforeTree,
					sessionId,
				});
				const postObsTaint = taintFence.evaluateSink({
					actionKind: "ground_and_act",
					sessionId,
					targetDescription: parsed.data.targetDescription,
				});
				if (!postObsTaint.allowed) return denyPolicy(context, invocation, targetId, postObsTaint);
				if (beforeObs.frame === undefined) {
					await recordAudit(context, invocation, "failed", targetId, "missing_frame");
					return jsonText(
						groundAndActResultSchema.parse({ error: "missing_frame", ok: false, targetId }),
					);
				}

				const frame: FullResFrameInput = {
					base64Data: beforeObs.frame.base64Data,
					heightPx: beforeObs.frame.height,
					mimeType: beforeObs.frame.mimeType,
					widthPx: beforeObs.frame.width,
				};
				const grounding = await resolveCloudPrecisionGrounding({
					coarseHint: parsed.data.coarseHint,
					frame,
					minConfidence: parsed.data.minConfidence,
					ports: buildGroundingPorts(context, options?.cloudGroundingPorts),
					signal: invocation.signal,
					targetDescription: parsed.data.targetDescription,
				});
				if (!grounding.ok || grounding.point1k === undefined) {
					const denied =
						grounding.safetyDecision === "require_confirmation" ||
						grounding.safetyDecision === "blocked";
					await recordAudit(
						context,
						invocation,
						denied ? "denied" : "failed",
						targetId,
						grounding.error ?? "grounding_failed",
						{ ...groundingMeta(grounding) },
					);
					return jsonText(
						groundAndActResultSchema.parse({
							error: grounding.error ?? "grounding_failed",
							ok: false,
							targetId,
							...groundingMeta(grounding),
						}),
					);
				}

				const step = compileGroundedStep(parsed.data.action, grounding.point1k, located.target);
				const intentCheck = evaluateStepIntentFence([step], gateway.config);
				if (!intentCheck.allowed) return denyPolicy(context, invocation, targetId, intentCheck);
				const actOutcome = await gateway.act(
					{
						observeAfter: false,
						settleMs: 0,
						steps: [step],
						targetId,
						yieldOnHumanInput: parsed.data.yieldOnHumanInput,
					},
					invocation.signal,
				);
				if (!actOutcome.ok) {
					await recordAudit(
						context,
						invocation,
						"failed",
						targetId,
						actOutcome.abortedReason ?? "act_aborted",
						{ completedSteps: actOutcome.completedSteps },
					);
					return jsonText(
						groundAndActResultSchema.parse({
							error: actOutcome.abortedReason ?? "act_aborted",
							ok: false,
							...(grounding.provider ? { provider: grounding.provider } : {}),
							resolvedPoint1k: grounding.point1k,
							targetId,
						}),
					);
				}

				if (!parsed.data.observeAfter) {
					await recordAudit(context, invocation, "ok", targetId, undefined, {
						action: parsed.data.action,
						...groundingMeta(grounding),
					});
					return jsonText(
						groundAndActResultSchema.parse({ ok: true, targetId, ...groundingMeta(grounding) }),
					);
				}

				let afterObs: DeviceObservationResult | undefined;
				const quiescence = await waitForUiQuiescence({
					config: parsed.data.quiescence,
					minDelayMs: 60,
					sample: async () => {
						const obs = await gateway.observe(observeReq(true), invocation.signal);
						afterObs = obs;
						return {
							a11yHash: sha256Hex(formatCompactUiTree(obs.uiNodes ?? [])),
							...(obs.frame?.base64Data ? { frameHash: sha256Hex(obs.frame.base64Data) } : {}),
							uiNodes: obs.uiNodes,
						};
					},
					signal: invocation.signal,
				});
				afterObs ??= await gateway.observe(observeReq(true), invocation.signal);
				const afterTree = compactTreeFor(afterObs);
				taintFence.observeSurface({
					activeApp: afterObs.activeApp,
					compactTree: afterTree,
					sessionId,
				});
				const a11yDiff =
					parsed.data.includeA11yDiff && afterObs.uiNodes !== undefined
						? computeUiTreeDiff(beforeObs.uiNodes, afterObs.uiNodes)
						: undefined;
				const verification = verifyPostActionEffect({
					after: { ...afterObs, ...(afterTree === undefined ? {} : { compactTree: afterTree }) },
					before: {
						...beforeObs,
						...(beforeTree === undefined ? {} : { compactTree: beforeTree }),
					},
				});
				const result = groundAndActResultSchema.parse({
					...(a11yDiff ? { a11yDiff } : {}),
					ok: true,
					quiescenceElapsedMs: quiescence.elapsedMs,
					settled: quiescence.settled,
					targetId,
					...groundingMeta(grounding),
				});
				await recordAudit(context, invocation, "ok", targetId, undefined, {
					action: parsed.data.action,
					postActionVerdict: verification.verdict,
					settled: quiescence.settled,
				});
				const lastActionTrail = gateway.consumeOrPeekActionTrail(targetId);
				const ingested = await ingestObservationResult(
					context,
					afterObs,
					true,
					invocation.conversationId,
					{ ...(lastActionTrail ? { lastActionTrail } : {}), somGrid: true },
				);
				const header = JSON.stringify({
					...result,
					postActionVerdict: verification.verdict,
					...(verification.retryHint ? { retryHint: verification.retryHint } : {}),
				});
				return {
					content: [
						{ text: `${header}\n\n${ingested.toolResult.content[0]?.text ?? ""}`, type: "text" },
					],
					...(ingested.toolResult.images ? { images: ingested.toolResult.images } : {}),
				};
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				await recordAudit(context, invocation, "failed", targetId, reason);
				return jsonText({ error: reason, ok: false, targetId });
			}
		},
		modelName: DEVICE_GROUND_AND_ACT_MODEL_NAME,
		name: DEVICE_GROUND_AND_ACT_TOOL,
		parameters: {
			properties: {
				action: {
					enum: ["click", "double_click", "right_click", "hover", "tap", "long_press"],
					type: "string",
				},
				coarseHint: { type: "object" },
				includeA11yDiff: { type: "boolean" },
				minConfidence: { maximum: 0.99, minimum: 0.1, type: "number" },
				observeAfter: { type: "boolean" },
				quiescence: { type: "object" },
				targetDescription: { type: "string" },
				targetId: { type: "string" },
				yieldOnHumanInput: { type: "boolean" },
			},
			required: ["targetDescription"],
			type: "object",
		},
		policy: { lazy: true, maxConcurrent: 1, surface: "chat", timeoutMs: 45_000 },
		requiredPermissions: ["tools", "media.write", "audit.write", "model.call"],
	};
	context.tools.register(tool);
}
