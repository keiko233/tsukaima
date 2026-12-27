import { randomUUID } from "node:crypto";
import {
	deviceActRequestSchema,
	deviceAutopilotRequestSchema,
	deviceWatcherConditionSchema,
} from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import type { CrossStepTaintFence } from "../cross-step-taint-fence.ts";
import {
	formatCompactUiTree,
	ingestObservationResult,
	resolveActionStepsWithSnapshot,
} from "../media-ingest.ts";
import { computeUiTreeDiff } from "../ui-quiescence.ts";
import {
	DEVICE_ACT_MODEL_NAME,
	DEVICE_ACT_TOOL,
	DEVICE_AUTOPILOT_MODEL_NAME,
	DEVICE_AUTOPILOT_TOOL,
	DEVICE_POLICY_MODEL_NAME,
	DEVICE_POLICY_TOOL,
	DEVICE_WATCH_MODEL_NAME,
	DEVICE_WATCH_TOOL,
} from "../manifest.ts";
import {
	evaluateCallerAuthorization,
	evaluateHumanYieldFence,
	evaluateStepIntentFence,
	evaluateTargetAppFence,
} from "../policy-fence.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";

const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

async function recordAudit(
	context: PluginContext,
	invocation: ToolInvocationContext,
	action: string,
	result: "ok" | "denied" | "failed",
	targetId: string | undefined,
	reason?: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	try {
		await context.audit?.record({
			action,
			...(invocation.senderPlatformId ? { actorId: invocation.senderPlatformId } : {}),
			actorKind: invocation.senderPlatformId === undefined ? "agent" : "user",
			...(payload ? { payload } : {}),
			...(reason ? { reason } : {}),
			result,
			...(targetId ? { targetId } : {}),
			targetKind: "device",
		});
	} catch {}
}

function defaultTargetId(
	input: Record<string, unknown>,
	gateway: DeviceGatewayService,
): string | undefined {
	if (typeof input.targetId === "string" && input.targetId.trim().length > 0) {
		return input.targetId.trim();
	}
	const targets = gateway.listTargets();
	return targets.length === 1 ? targets[0]?.targetId : undefined;
}

export function registerDeviceActAndAutopilotTools(
	context: PluginContext,
	gateway: DeviceGatewayService,
	taintFence?: CrossStepTaintFence,
): void {
	const actTool: PluginTool = {
		description:
			"Execute a short, guarded sequence of normalized [0, 1000] or #ref UI actions (pointer, touch, keyboard/CJK text, gamepad, system focus/intents, wait_ui, assert_text) on a connected device or game window. For pointer/touch gestures that must stay continuous across multiple points (for example pressing a game unit card, dragging to a board tile, holding, then dragging in the facing direction and releasing), use action='path' with 2-16 waypoints [{x, y, holdMs?}] instead of separate drag/swipe steps; release happens automatically at the last waypoint. Use only for brief immediate steps; for multi-phase, long-running, or open-ended work (such as playing a game, waiting on downloads/installs, or cross-app workflows), call goal_start instead so the parent chat stays non-blocking. Use an android: target with touch steps for Android/Waydroid content (including Unity); a linux: pointer targets only native desktop surfaces. Aborts immediately on assertion mismatch or physical human input.",
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			const targetId = defaultTargetId(input, gateway);
			if (targetId === undefined) return jsonText({ error: "target_id_required" });
			const located = gateway.findTarget(targetId);
			if (located === null) return jsonText({ error: `target_not_found:${targetId}` });

			const parsed = deviceActRequestSchema.safeParse({ ...input, targetId });
			if (!parsed.success) {
				return jsonText({ error: "invalid_act_request", issues: parsed.error.issues });
			}
			const hasSystemIntent = parsed.data.steps.some((step) => step.kind === "system");
			const sessionId = invocation.conversationId ?? invocation.senderPlatformId ?? "default";
			const checks = [
				evaluateCallerAuthorization(invocation, gateway.config, hasSystemIntent),
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
				evaluateStepIntentFence(parsed.data.steps, gateway.config),
			];
			if (taintFence)
				checks.push(
					taintFence.evaluateSink({
						actionKind: "device_act",
						sessionId,
						steps: parsed.data.steps,
					}),
				);
			for (const check of checks) {
				if (!check.allowed) {
					const d = check.detail === undefined ? undefined : { detail: check.detail };
					await recordAudit(
						context,
						invocation,
						DEVICE_ACT_TOOL,
						"denied",
						targetId,
						check.reason,
						d,
					);
					return jsonText({ detail: check.detail, error: check.reason, targetId });
				}
			}

			const preUiNodes = gateway.cachedUiNodes(targetId);
			const resolved = resolveActionStepsWithSnapshot(parsed.data.steps, preUiNodes);
			if (resolved.error !== undefined) {
				return jsonText({ error: resolved.error, targetId });
			}

			try {
				const outcome = await gateway.act(
					{ ...parsed.data, steps: resolved.steps },
					invocation.signal,
				);
				await recordAudit(
					context,
					invocation,
					DEVICE_ACT_TOOL,
					outcome.ok ? "ok" : "failed",
					targetId,
					outcome.abortedReason,
					{
						completedSteps: outcome.completedSteps,
						ok: outcome.ok,
						totalSteps: outcome.totalSteps,
					},
				);
				let observation = outcome.observation;
				if (parsed.data.observeAfter && observation?.frame === undefined) {
					try {
						const opts = { includeFrame: true, includeUiTree: true, maxUiNodes: 80, somGrid: true };
						observation = await gateway.observe({ ...opts, targetId }, invocation.signal);
					} catch {}
				}
				if (observation !== undefined) {
					const compactTree =
						observation.compactTree ??
						(observation.uiNodes ? formatCompactUiTree(observation.uiNodes) : undefined);
					taintFence?.observeSurface({ activeApp: observation.activeApp, compactTree, sessionId });
					const lastActionTrail = gateway.consumeOrPeekActionTrail(targetId);
					const ingested = await ingestObservationResult(
						context,
						observation,
						true,
						invocation.conversationId,
						{
							...(lastActionTrail === undefined ? {} : { lastActionTrail }),
							somGrid: true,
						},
					);
					const a11yDiff =
						observation.uiNodes !== undefined
							? computeUiTreeDiff(preUiNodes, observation.uiNodes)
							: undefined;
					const header = JSON.stringify({
						...(a11yDiff === undefined ? {} : { a11yDiff }),
						abortedReason: outcome.abortedReason,
						completedSteps: outcome.completedSteps,
						ok: outcome.ok,
						targetId: outcome.targetId,
						totalSteps: outcome.totalSteps,
					});
					return {
						content: [
							{
								text: `${header}\n\n${ingested.toolResult.content[0]?.text ?? ""}`,
								type: "text",
							},
						],
						...(ingested.toolResult.images === undefined
							? {}
							: { images: ingested.toolResult.images }),
					};
				}
				return jsonText(outcome);
			} catch (error) {
				return jsonText({
					error: error instanceof Error ? error.message : String(error),
					targetId,
				});
			}
		},
		modelName: DEVICE_ACT_MODEL_NAME,
		name: DEVICE_ACT_TOOL,
		parameters: {
			properties: {
				observeAfter: {
					description: "Capture a fresh observation snapshot right after steps settle.",
					type: "boolean",
				},
				settleMs: {
					description: "Milliseconds to wait between steps or before observeAfter (default 120).",
					maximum: 5_000,
					minimum: 0,
					type: "integer",
				},
				steps: {
					description:
						"Ordered action steps (kind: pointer | touch | a11y | keyboard | gamepad | system | wait_ui | assert_text). For pointer/touch action='path', provide waypoints (2-16 normalized [0,1000] points) and optional per-segment durationMs to keep one press-move-hold-release gesture continuous; the pointer presses at the first point and releases at the last point.",
					items: {
						properties: {
							action: {
								description:
									"Kind-specific action. Pointer/touch supports move, click, double_click, right_click, down, up, drag, path, scroll, tap, long_press, swipe, pinch. Use 'path' for continuous multi-waypoint gestures such as game deploy + facing.",
								type: "string",
							},
							durationMs: {
								description:
									"Duration in milliseconds. For pointer/touch action='path' this is applied per segment (default 180, max 2000).",
								maximum: 10_000,
								minimum: 0,
								type: "integer",
							},
							holdEndMs: {
								description:
									"Optional dwell after reaching the endpoint of a pointer/touch drag or swipe, in milliseconds (0-2000).",
								maximum: 2_000,
								minimum: 0,
								type: "integer",
							},
							holdStartMs: {
								description:
									"Optional dwell after pressing before moving in a pointer/touch drag or swipe, in milliseconds (0-2000).",
								maximum: 2_000,
								minimum: 0,
								type: "integer",
							},
							kind: {
								description: "Step kind.",
								enum: [
									"pointer",
									"touch",
									"a11y",
									"keyboard",
									"gamepad",
									"system",
									"wait_ui",
									"assert_text",
								],
								type: "string",
							},
							waypoints: {
								description:
									"Required when action='path': 2-16 normalized [0,1000] waypoints. Moves to the first point, presses, interpolates through each waypoint, holds for each waypoint's holdMs (0-2000) if set, and releases at the last point. Example: [{x:120,y:860,holdMs:80},{x:520,y:430,holdMs:120},{x:690,y:360}] deploys a unit and drags its facing in one gesture.",
								items: {
									properties: {
										holdMs: {
											description:
												"Optional dwell at this waypoint in milliseconds (0-2000), e.g. 120 on a board tile before dragging toward the facing direction.",
											maximum: 2_000,
											minimum: 0,
											type: "integer",
										},
										x: { maximum: 1_000, minimum: 0, type: "number" },
										y: { maximum: 1_000, minimum: 0, type: "number" },
									},
									required: ["x", "y"],
									type: "object",
								},
								maxItems: 16,
								minItems: 2,
								type: "array",
							},
						},
						type: "object",
					},
					type: "array",
				},
				targetId: {
					description: "Target ID from device_list (optional when one target is connected).",
					type: "string",
				},
				yieldOnHumanInput: {
					description: "Abort immediately if physical mouse/keyboard input occurs (default true).",
					type: "boolean",
				},
			},
			required: ["steps"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 1,
			surface: "chat",
			timeoutMs: 45_000,
		},
		requiredPermissions: ["tools", "media.write", "audit.write"],
	};

	const watchTool: PluginTool = {
		description:
			"Manage zero-token edge watchers (add, remove, list) that monitor UI text, selectors, frame deltas, or ROI brightness locally on the edge node and push alerts into turn context.",
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			const auth = evaluateCallerAuthorization(invocation, gateway.config, false);
			if (!auth.allowed) return jsonText({ error: auth.reason });

			const action = typeof input.action === "string" ? input.action : "list";
			if (action === "list") {
				return jsonText({ watchers: gateway.listWatchers(invocation.conversationId) });
			}
			if (action === "remove") {
				const watcherId = typeof input.watcherId === "string" ? input.watcherId.trim() : "";
				if (watcherId.length === 0) return jsonText({ error: "watcher_id_required" });
				const removed = await gateway.removeWatcher(watcherId, invocation.signal);
				return jsonText({ removed, watcherId });
			}
			if (action !== "add") return jsonText({ error: "invalid_watch_action" });

			const targetId = defaultTargetId(input, gateway);
			if (targetId === undefined) return jsonText({ error: "target_id_required" });
			const cond = deviceWatcherConditionSchema.safeParse(input.condition);
			if (!cond.success) {
				return jsonText({ error: "invalid_watch_condition", issues: cond.error.issues });
			}
			const watcherId =
				typeof input.watcherId === "string" && input.watcherId.trim().length > 0
					? input.watcherId.trim()
					: `watch-${randomUUID().slice(0, 8)}`;
			const intervalMs =
				typeof input.intervalMs === "number" && Number.isFinite(input.intervalMs)
					? Math.min(60_000, Math.max(200, Math.trunc(input.intervalMs)))
					: 1_000;
			try {
				const spec = await gateway.upsertWatcher(
					{
						condition: cond.data,
						...(invocation.conversationId === undefined
							? {}
							: { conversationId: invocation.conversationId }),
						createdAtMs: Date.now(),
						intervalMs,
						...(typeof input.goalId === "string" && input.goalId.trim().length > 0
							? { goalId: input.goalId.trim() }
							: {}),
						...(typeof input.label === "string" && input.label.trim().length > 0
							? { label: input.label.trim() }
							: {}),
						once: input.once !== false,
						targetId,
						watcherId,
					},
					invocation.signal,
				);
				return jsonText({ ok: true, watcher: spec });
			} catch (error) {
				return jsonText({ error: error instanceof Error ? error.message : String(error) });
			}
		},
		modelName: DEVICE_WATCH_MODEL_NAME,
		name: DEVICE_WATCH_TOOL,
		parameters: {
			properties: {
				action: { enum: ["add", "remove", "list"], type: "string" },
				condition: {
					description:
						"Watcher trigger rule (kind: text_match | ui_selector | frame_delta | roi_luma).",
					type: "object",
				},
				goalId: {
					description: "Optional Goal ID to wake when this watcher triggers.",
					type: "string",
				},
				intervalMs: { maximum: 60_000, minimum: 200, type: "integer" },
				label: { type: "string" },
				once: { type: "boolean" },
				targetId: { type: "string" },
				watcherId: { type: "string" },
			},
			required: ["action"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "chat",
			timeoutMs: 15_000,
		},
		requiredPermissions: ["tools"],
	};

	const executeLocalActionPolicy = async (
		toolId: string,
		input: Record<string, unknown>,
		invocation: ToolInvocationContext,
	): Promise<ToolResult> => {
		if (!gateway.config.enabled) return jsonText({ error: "disabled" });
		const targetId = defaultTargetId(input, gateway);
		const parsed = deviceAutopilotRequestSchema.safeParse({
			...input,
			...(targetId === undefined ? {} : { targetId }),
		});
		if (!parsed.success) {
			return jsonText({ error: "invalid_autopilot_request", issues: parsed.error.issues });
		}
		const auth = evaluateCallerAuthorization(
			invocation,
			gateway.config,
			parsed.data.action === "start" || parsed.data.action === "emergency_stop",
		);
		if (!auth.allowed) {
			await recordAudit(context, invocation, toolId, "denied", parsed.data.targetId, auth.reason);
			return jsonText({ error: auth.reason });
		}
		if (parsed.data.action === "start") {
			if (parsed.data.targetId === undefined) return jsonText({ error: "target_id_required" });
			if (parsed.data.goal === undefined) return jsonText({ error: "autopilot_goal_required" });
			const located = gateway.findTarget(parsed.data.targetId);
			if (located === null) {
				return jsonText({ error: `target_not_found:${parsed.data.targetId}` });
			}
			for (const fence of [
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
			]) {
				if (!fence.allowed) {
					await recordAudit(
						context,
						invocation,
						toolId,
						"denied",
						parsed.data.targetId,
						fence.reason,
					);
					return jsonText({ detail: fence.detail, error: fence.reason });
				}
			}
		}
		try {
			const result = await gateway.autopilot(parsed.data, invocation.signal);
			await recordAudit(context, invocation, toolId, "ok", parsed.data.targetId, undefined, {
				action: parsed.data.action,
			});
			return jsonText({ action: parsed.data.action, ok: true, result });
		} catch (error) {
			return jsonText({ error: error instanceof Error ? error.message : String(error) });
		}
	};

	const policyParameters: PluginTool["parameters"] = {
		properties: {
			action: { enum: ["start", "stop", "status", "emergency_stop"], type: "string" },
			backendUrl: {
				description:
					"Optional local OpenAI-compatible VLA endpoint (for example http://127.0.0.1:8081/v1/chat/completions).",
				type: "string",
			},
			executionId: {
				description: "Optional execution ID for stopping a specific loop run.",
				type: "string",
			},
			fps: { maximum: 30, minimum: 0.5, type: "number" },
			goal: {
				description: "Short-horizon local action-policy objective (not a full long-running Goal).",
				type: "string",
			},
			goalId: { description: "Optional owning Goal ID to bind status callbacks.", type: "string" },
			maxDurationMs: { maximum: 600_000, minimum: 500, type: "integer" },
			model: { type: "string" },
			requestTimeoutMs: { maximum: 60_000, minimum: 500, type: "integer" },
			targetId: { type: "string" },
			yieldOnHumanInput: { type: "boolean" },
		},
		required: ["action"],
		type: "object",
	};

	const policyTool: PluginTool = {
		description:
			"Start, inspect, or stop a short-horizon high-frequency (0.5-30 Hz) local action-policy loop on the edge node (or trigger global emergency_stop). This is a low-level local motion/control primitive—use goal_start for multi-phase or long-running work.",
		execute: (input, invocation) => executeLocalActionPolicy(DEVICE_POLICY_TOOL, input, invocation),
		modelName: DEVICE_POLICY_MODEL_NAME,
		name: DEVICE_POLICY_TOOL,
		parameters: policyParameters,
		policy: { lazy: true, maxConcurrent: 1, surface: "chat", timeoutMs: 20_000 },
		requiredPermissions: ["tools", "audit.write"],
	};

	const autopilotCompatTool: PluginTool = {
		description:
			"[Deprecated alias for device_policy] Control a short-horizon local action-policy loop on the edge node or trigger emergency_stop. Prefer device_policy for local loops and goal_start for long-running work.",
		execute: (input, invocation) =>
			executeLocalActionPolicy(DEVICE_AUTOPILOT_TOOL, input, invocation),
		modelName: DEVICE_AUTOPILOT_MODEL_NAME,
		name: DEVICE_AUTOPILOT_TOOL,
		parameters: policyParameters,
		policy: { lazy: true, maxConcurrent: 1, surface: "chat", timeoutMs: 20_000 },
		requiredPermissions: ["tools", "audit.write"],
	};

	context.tools.register(actTool);
	context.tools.register(watchTool);
	context.tools.register(policyTool);
	context.tools.register(autopilotCompatTool);
}
