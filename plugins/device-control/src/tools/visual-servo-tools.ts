import {
	visualServoDragRequestSchema,
	visualServoDragResultSchema,
	visualServoTiltQuiescenceSchema,
	type DeviceActionStep,
} from "@tsukaima/contracts";
import type { PluginContext, PluginTool } from "@tsukaima/sdk";
import { CrossStepTaintFence } from "../cross-step-taint-fence.ts";
import { DEVICE_SERVO_DRAG_MODEL_NAME, DEVICE_SERVO_DRAG_TOOL } from "../manifest.ts";
import { ingestObservationResult } from "../media-ingest.ts";
import {
	evaluateCallerAuthorization,
	evaluateHumanYieldFence,
	evaluateTargetAppFence,
} from "../policy-fence.ts";
import type { RgbaSurface } from "../som-renderer.ts";
import { waitForUiQuiescence } from "../ui-quiescence.ts";
import {
	computeSurfaceDiffRatio,
	estimateTiltedTargetCoordinate,
} from "../visual-servo-homography.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";
import {
	SERVO_TOOL_PARAMETERS,
	clamp1k,
	computeServoEngagePoint,
	decodePngFrame,
	failServoResult,
	jsonText,
	recordServoAudit,
	releasePointerAtStart,
	resolveServoStepKind,
	sha256Hex,
	sleepWithSignal,
} from "./visual-servo-helpers.ts";

export function registerDeviceVisualServoTool(
	context: PluginContext,
	gateway: DeviceGatewayService,
	taintFence: CrossStepTaintFence = new CrossStepTaintFence(),
): void {
	const tool: PluginTool = {
		description:
			"Closed-loop visual-servoed split-drag for dynamic viewports where dragging triggers camera perspective tilt, pan, zoom, or highlight overlays. Press-and-nudges to trigger tilt, waits for tilt quiescence, tracks the true drop coordinate via 8-DOF planar homography + Sobel-gradient ZNCC, releases safely at start on tracking loss, and optionally applies a post-drop directional orientation swipe.",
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
			const parsed = visualServoDragRequestSchema.safeParse({ ...input, targetId });
			if (!parsed.success) {
				return jsonText({ error: "invalid_servo_drag_request", issues: parsed.error.issues });
			}
			const req = parsed.data;
			const sessionId = invocation.conversationId ?? invocation.senderPlatformId ?? "default";
			for (const check of [
				evaluateCallerAuthorization(invocation, gateway.config, false),
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
				taintFence.evaluateSink({ actionKind: "device_act", sessionId }),
			]) {
				if (!check.allowed) {
					await recordServoAudit(
						context,
						invocation,
						"denied",
						targetId,
						check.reason,
						check.detail ? { detail: check.detail } : undefined,
					);
					return failServoResult(req, targetId, check.reason);
				}
			}

			const observeRaw = (signal?: AbortSignal, fastCapture = false) =>
				gateway.observe(
					{
						fastCapture,
						includeFrame: true,
						includeUiTree: false,
						maxUiNodes: 1,
						somGrid: false,
						targetId,
					},
					signal,
				);
			const beforeObs = await observeRaw(invocation.signal).catch((err: unknown) =>
				err instanceof Error ? err : new Error(String(err)),
			);
			if (beforeObs instanceof Error) {
				await recordServoAudit(context, invocation, "failed", targetId, beforeObs.message);
				return failServoResult(req, targetId, beforeObs.message);
			}
			taintFence.observeSurface({ activeApp: beforeObs.activeApp, sessionId });
			const beforeSurface = decodePngFrame(beforeObs.frame);
			if (beforeSurface === undefined) {
				await recordServoAudit(
					context,
					invocation,
					"failed",
					targetId,
					"unsupported_or_missing_pre_tilt_png",
				);
				return failServoResult(req, targetId, "unsupported_or_missing_pre_tilt_png");
			}

			const stepKind = resolveServoStepKind(req.inputKind, located.target);
			const engagePoint = computeServoEngagePoint(
				req.start,
				req.targetBeforeTilt,
				req.engageMoveDelta,
			);
			let pointerHeld = false;
			let safeReleased = false;
			const safeRelease = async () => {
				pointerHeld = false;
				safeReleased = true;
				await releasePointerAtStart(gateway, targetId, stepKind, req.start);
			};

			try {
				const engageRes = await gateway.act(
					{
						observeAfter: false,
						settleMs: 0,
						steps: [
							{ action: "down", kind: stepKind, x: req.start.x, y: req.start.y },
							{ action: "move", kind: stepKind, x: engagePoint.x, y: engagePoint.y },
						],
						targetId,
						yieldOnHumanInput: req.yieldOnHumanInput,
					},
					invocation.signal,
				);
				if (engageRes.completedSteps >= 1) pointerHeld = true;
				if (!engageRes.ok) {
					if (pointerHeld) await safeRelease();
					const reason = engageRes.abortedReason ?? "engage_drag_failed";
					await recordServoAudit(context, invocation, "failed", targetId, reason, {
						releasedSafelyAtStart: safeReleased,
					});
					return failServoResult(
						req,
						targetId,
						reason,
						safeReleased ? { releasedSafelyAtStart: true } : undefined,
					);
				}

				const qCfg = req.tiltQuiescence ?? visualServoTiltQuiescenceSchema.parse({});
				let prevSurface: RgbaSurface | undefined;
				let afterTiltSurface: RgbaSurface | undefined;
				const quiescence = await waitForUiQuiescence({
					config: {
						enabled: true,
						frameDiffThresholdRatio: qCfg.frameDiffThresholdRatio,
						maxWaitMs: Math.max(100, qCfg.maxWaitMs),
						pollIntervalMs: Math.max(40, qCfg.pollIntervalMs),
						requiredStableSamples: qCfg.requiredStableSamples,
					},
					minDelayMs: qCfg.minDelayMs,
					sample: async () => {
						const obs = await observeRaw(invocation.signal);
						const decoded = decodePngFrame(obs.frame);
						const frameDiffRatio =
							decoded !== undefined && prevSurface !== undefined
								? computeSurfaceDiffRatio(prevSurface, decoded)
								: undefined;
						prevSurface = decoded;
						afterTiltSurface = decoded;
						return {
							...(frameDiffRatio === undefined ? {} : { frameDiffRatio }),
							...(obs.frame?.base64Data ? { frameHash: sha256Hex(obs.frame.base64Data) } : {}),
						};
					},
					signal: invocation.signal,
				});

				const liveTarget = gateway.findTarget(targetId)?.target;
				const humanYielded =
					liveTarget !== undefined && !evaluateHumanYieldFence(liveTarget).allowed;
				if (quiescence.reason === "aborted" || humanYielded || afterTiltSurface === undefined) {
					await safeRelease();
					const reason = humanYielded
						? "human_input_yield_active"
						: quiescence.reason === "aborted"
							? "visual_servo_aborted"
							: "unsupported_or_missing_post_tilt_png";
					await recordServoAudit(context, invocation, "failed", targetId, reason, {
						releasedSafelyAtStart: true,
					});
					return failServoResult(req, targetId, reason, {
						releasedSafelyAtStart: true,
						tiltElapsedMs: quiescence.elapsedMs,
						tiltSettled: quiescence.settled,
					});
				}

				const t0 = performance.now();
				const servo = estimateTiltedTargetCoordinate({
					afterSurface: afterTiltSurface,
					beforeSurface,
					...(req.excludeHudBands === undefined ? {} : { excludeHudBands: req.excludeHudBands }),
					fingerMaskPoint1k: engagePoint,
					minConfidence: req.minConfidence,
					searchRadius1k: req.searchRadius1k,
					targetBeforeTilt1k: req.targetBeforeTilt,
				});
				const servoComputeMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
				if (!servo.ok || servo.correctedTarget1k === undefined) {
					await safeRelease();
					const reason = servo.error ?? "visual_servo_lost_track";
					await recordServoAudit(context, invocation, "failed", targetId, reason, {
						inlierCount: servo.inlierCount,
						releasedSafelyAtStart: true,
						servoComputeMs,
					});
					return failServoResult(req, targetId, reason, {
						...(servo.confidence === undefined ? {} : { confidence: servo.confidence }),
						...(servo.homographyPredicted1k === undefined
							? {}
							: { homographyPredicted1k: servo.homographyPredicted1k }),
						...(servo.inlierCount === undefined ? {} : { inlierCount: servo.inlierCount }),
						releasedSafelyAtStart: true,
						servoComputeMs,
						tiltElapsedMs: quiescence.elapsedMs,
						tiltSettled: quiescence.settled,
						...(servo.znccScore === undefined ? {} : { znccScore: servo.znccScore }),
					});
				}

				const drop = servo.correctedTarget1k;
				const moveRes = await gateway.act(
					{
						observeAfter: false,
						settleMs: 0,
						steps: [
							{
								action: "move",
								durationMs: req.moveDurationMs,
								kind: stepKind,
								x: drop.x,
								y: drop.y,
							},
						],
						targetId,
						yieldOnHumanInput: req.yieldOnHumanInput,
					},
					invocation.signal,
				);
				if (!moveRes.ok) throw new Error(moveRes.abortedReason ?? "servo_move_failed");
				if (!(await sleepWithSignal(req.holdBeforeReleaseMs, invocation.signal))) {
					throw new Error("visual_servo_aborted");
				}
				const upRes = await gateway.act(
					{
						observeAfter: false,
						settleMs: 0,
						steps: [{ action: "up", kind: stepKind, x: drop.x, y: drop.y }],
						targetId,
						yieldOnHumanInput: false,
					},
					invocation.signal,
				);
				if (!upRes.ok) throw new Error(upRes.abortedReason ?? "servo_release_failed");
				pointerHeld = false;

				let postDropFlickApplied: boolean | undefined;
				if (req.postDropFlick !== undefined) {
					const flick = req.postDropFlick;
					if (!(await sleepWithSignal(flick.settleMs, invocation.signal))) {
						postDropFlickApplied = false;
					} else {
						const toX = clamp1k(drop.x + flick.dx);
						const toY = clamp1k(drop.y + flick.dy);
						const flickStep: DeviceActionStep =
							stepKind === "touch"
								? {
										action: "swipe",
										durationMs: flick.durationMs,
										kind: "touch",
										toX,
										toY,
										x: drop.x,
										y: drop.y,
									}
								: {
										action: "drag",
										durationMs: flick.durationMs,
										kind: "pointer",
										toX,
										toY,
										x: drop.x,
										y: drop.y,
									};
						const flickRes = await gateway.act(
							{
								observeAfter: false,
								settleMs: 0,
								steps: [flickStep],
								targetId,
								yieldOnHumanInput: req.yieldOnHumanInput,
							},
							invocation.signal,
						);
						postDropFlickApplied = flickRes.ok;
					}
				}

				const payload = visualServoDragResultSchema.parse({
					...(servo.confidence === undefined ? {} : { confidence: servo.confidence }),
					correctedTarget1k: drop,
					...(servo.homographyPredicted1k === undefined
						? {}
						: { homographyPredicted1k: servo.homographyPredicted1k }),
					...(servo.inlierCount === undefined ? {} : { inlierCount: servo.inlierCount }),
					ok: true,
					...(postDropFlickApplied === undefined ? {} : { postDropFlickApplied }),
					servoComputeMs,
					...(servo.shiftVector1k === undefined ? {} : { shiftVector1k: servo.shiftVector1k }),
					targetBeforeTilt: req.targetBeforeTilt,
					targetId,
					tiltElapsedMs: quiescence.elapsedMs,
					tiltSettled: quiescence.settled,
					...(servo.znccScore === undefined ? {} : { znccScore: servo.znccScore }),
				});
				await recordServoAudit(context, invocation, "ok", targetId, undefined, {
					confidence: servo.confidence,
					inlierCount: servo.inlierCount,
					postDropFlickApplied: postDropFlickApplied ?? false,
					servoComputeMs,
				});
				if (!req.observeAfter) return jsonText(payload);

				const afterObs = await observeRaw(invocation.signal, true);
				taintFence.observeSurface({ activeApp: afterObs.activeApp, sessionId });
				const lastActionTrail = gateway.consumeOrPeekActionTrail(targetId);
				const ingested = await ingestObservationResult(
					context,
					afterObs,
					true,
					invocation.conversationId,
					{ ...(lastActionTrail ? { lastActionTrail } : {}), somGrid: true },
				);
				return {
					content: [
						{
							text: `${JSON.stringify(payload)}\n\n${ingested.toolResult.content[0]?.text ?? ""}`,
							type: "text",
						},
					],
					...(ingested.toolResult.images ? { images: ingested.toolResult.images } : {}),
				};
			} catch (error) {
				if (pointerHeld) await safeRelease();
				const reason = error instanceof Error ? error.message : String(error);
				await recordServoAudit(context, invocation, "failed", targetId, reason, {
					releasedSafelyAtStart: safeReleased,
				});
				return failServoResult(
					req,
					targetId,
					reason,
					safeReleased ? { releasedSafelyAtStart: true } : undefined,
				);
			} finally {
				if (pointerHeld) await safeRelease();
			}
		},
		modelName: DEVICE_SERVO_DRAG_MODEL_NAME,
		name: DEVICE_SERVO_DRAG_TOOL,
		parameters: SERVO_TOOL_PARAMETERS,
		policy: { lazy: true, maxConcurrent: 1, surface: "chat", timeoutMs: 45_000 },
		requiredPermissions: ["tools", "media.write", "audit.write"],
	};
	context.tools.register(tool);
}
