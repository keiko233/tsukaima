import { randomUUID } from "node:crypto";
import {
	deviceActRequestSchema,
	deviceAutopilotRequestSchema,
	deviceWatcherConditionSchema,
} from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import { ingestObservationResult, resolveActionStepsWithSnapshot } from "../media-ingest.ts";
import {
	DEVICE_ACT_MODEL_NAME,
	DEVICE_ACT_TOOL,
	DEVICE_AUTOPILOT_MODEL_NAME,
	DEVICE_AUTOPILOT_TOOL,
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
): void {
	const actTool: PluginTool = {
		description:
			"Execute a guarded sequence of normalized [0, 1000] or #ref UI actions (pointer, touch, keyboard/CJK text, gamepad, system focus/intents, wait_ui, assert_text) on a connected device or game window. Use an android: target with touch steps for Android/Waydroid content (including Unity); a linux: pointer targets only native desktop surfaces. Aborts immediately on assertion mismatch or physical human input.",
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
			for (const check of [
				evaluateCallerAuthorization(invocation, gateway.config, hasSystemIntent),
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
				evaluateStepIntentFence(parsed.data.steps, gateway.config),
			]) {
				if (!check.allowed) {
					await recordAudit(
						context,
						invocation,
						DEVICE_ACT_TOOL,
						"denied",
						targetId,
						check.reason,
						check.detail === undefined ? undefined : { detail: check.detail },
					);
					return jsonText({ detail: check.detail, error: check.reason, targetId });
				}
			}

			const resolved = resolveActionStepsWithSnapshot(
				parsed.data.steps,
				gateway.cachedUiNodes(targetId),
			);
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
				if (outcome.observation !== undefined) {
					const ingested = await ingestObservationResult(
						context,
						outcome.observation,
						true,
						invocation.conversationId,
					);
					const header = JSON.stringify({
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
						"Ordered action steps (kind: pointer | touch | keyboard | gamepad | system | wait_ui | assert_text).",
					items: { type: "object" },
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

	const autopilotTool: PluginTool = {
		description:
			"Control high-frequency (up to 30 Hz) edge VLA autopilot policies (such as local GameScaling-0.8B/2B or NitroGen servers) or trigger a global emergency_stop kill-switch.",
		async execute(input, invocation) {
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
				await recordAudit(
					context,
					invocation,
					DEVICE_AUTOPILOT_TOOL,
					"denied",
					parsed.data.targetId,
					auth.reason,
				);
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
							DEVICE_AUTOPILOT_TOOL,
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
				await recordAudit(
					context,
					invocation,
					DEVICE_AUTOPILOT_TOOL,
					"ok",
					parsed.data.targetId,
					undefined,
					{ action: parsed.data.action },
				);
				return jsonText({ action: parsed.data.action, ok: true, result });
			} catch (error) {
				return jsonText({ error: error instanceof Error ? error.message : String(error) });
			}
		},
		modelName: DEVICE_AUTOPILOT_MODEL_NAME,
		name: DEVICE_AUTOPILOT_TOOL,
		parameters: {
			properties: {
				action: { enum: ["start", "stop", "status", "emergency_stop"], type: "string" },
				backendUrl: {
					description:
						"Optional local OpenAI-compatible VLA endpoint (for example http://127.0.0.1:8081/v1/chat/completions).",
					type: "string",
				},
				fps: { maximum: 30, minimum: 0.5, type: "number" },
				goal: {
					description: "Natural-language tactical/locomotion objective for the VLA policy.",
					type: "string",
				},
				maxDurationMs: { maximum: 600_000, minimum: 500, type: "integer" },
				model: { type: "string" },
				targetId: { type: "string" },
				yieldOnHumanInput: { type: "boolean" },
			},
			required: ["action"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 1,
			surface: "chat",
			timeoutMs: 20_000,
		},
		requiredPermissions: ["tools", "audit.write"],
	};

	context.tools.register(actTool);
	context.tools.register(watchTool);
	context.tools.register(autopilotTool);
}
