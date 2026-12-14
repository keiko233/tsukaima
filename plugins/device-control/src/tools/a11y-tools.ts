import {
	deviceA11yActionSchema,
	deviceUiSelectorSchema,
	matchesDeviceUiSelector,
	type DeviceActionStep,
	type DeviceUiSelector,
} from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import { DEVICE_A11Y_MODEL_NAME, DEVICE_A11Y_TOOL } from "../manifest.ts";
import { formatCompactUiTree } from "../media-ingest.ts";
import {
	evaluateCallerAuthorization,
	evaluateHumanYieldFence,
	evaluateTargetAppFence,
} from "../policy-fence.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";

const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

async function recordA11yAudit(
	context: PluginContext,
	invocation: ToolInvocationContext,
	result: "ok" | "denied" | "failed",
	targetId: string | undefined,
	reason?: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	try {
		await context.audit?.record({
			action: DEVICE_A11Y_TOOL,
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

function resolveDefaultTarget(
	input: Record<string, unknown>,
	gateway: DeviceGatewayService,
): string | undefined {
	if (typeof input.targetId === "string" && input.targetId.trim().length > 0) {
		return input.targetId.trim();
	}
	const targets = gateway.listTargets();
	return targets.length === 1 ? targets[0]?.targetId : undefined;
}

export function registerDeviceAccessibilityTool(
	context: PluginContext,
	gateway: DeviceGatewayService,
): void {
	const a11yTool: PluginTool = {
		description:
			"Inspect, search, and operate native accessibility trees (Android UIAutomator / Linux AT-SPI2) without capturing screenshots or guessing pixel coordinates. Supports op='tree' (full compact hierarchy), op='query' (filter elements by role, text, resourceId, interactive/editable/scrollable/checked states), and op='act' (semantic click, long_click, focus, set_text, clear_text, scroll_forward, scroll_backward, expand, collapse by #ref or selector).",
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			let targets = gateway.listTargets();
			if (targets.length === 0) {
				await gateway.refreshLocalProviders();
				targets = gateway.listTargets();
			}
			const targetId = resolveDefaultTarget(input, gateway);
			if (targetId === undefined) {
				return jsonText({
					availableTargets: targets.map((t) => t.targetId),
					error: targets.length === 0 ? "no_devices_connected" : "target_id_required",
				});
			}
			const located = gateway.findTarget(targetId);
			if (located === null) {
				return jsonText({ error: `target_not_found:${targetId}` });
			}

			const op = typeof input.op === "string" ? input.op.trim() : "tree";
			const maxUiNodes =
				typeof input.maxNodes === "number" && Number.isFinite(input.maxNodes)
					? Math.min(250, Math.max(1, Math.trunc(input.maxNodes)))
					: 120;

			if (op === "tree" || op === "query") {
				const auth = evaluateCallerAuthorization(invocation, gateway.config, false);
				if (!auth.allowed) return jsonText({ error: auth.reason, targetId });

				try {
					const useCache = input.fresh === false && gateway.cachedUiNodes(targetId) !== undefined;
					const observation = useCache
						? undefined
						: await gateway.observe(
								{
									fastCapture: false,
									includeFrame: false,
									includeUiTree: true,
									maxUiNodes,
									somGrid: false,
									targetId,
								},
								invocation.signal,
							);
					const allNodes = observation?.uiNodes ?? gateway.cachedUiNodes(targetId) ?? [];

					const selectorCandidate: Record<string, unknown> = {
						...(typeof input.selector === "object" && input.selector !== null
							? input.selector
							: {}),
						...(typeof input.role === "string" ? { role: input.role } : {}),
						...(typeof input.query === "string" ? { textContains: input.query } : {}),
						...(typeof input.resourceId === "string" ? { resourceId: input.resourceId } : {}),
						...(input.interactiveOnly === true ? { interactive: true } : {}),
					};
					const parsedSelector = deviceUiSelectorSchema.safeParse(selectorCandidate);
					const selector: DeviceUiSelector = parsedSelector.success ? parsedSelector.data : {};
					const filtered =
						op === "query" || Object.keys(selector).length > 0
							? allNodes.filter((node) => matchesDeviceUiSelector(node, selector))
							: allNodes;

					const activeApp = observation?.activeApp ?? located.target.activeApp;
					const header = [
						`Target: ${targetId} (${located.target.platform}, ${located.target.resolution.width}x${located.target.resolution.height})`,
						`Active app: ${activeApp?.title ?? activeApp?.packageName ?? activeApp?.appId ?? "unknown"}`,
						`Matched nodes: ${filtered.length} / ${allNodes.length}`,
						...(observation?.uiTreeSkippedReason === undefined
							? []
							: [`Note: ${observation.uiTreeSkippedReason}`]),
						"Accessibility nodes:",
						formatCompactUiTree(filtered),
					];
					return { content: [{ text: header.join("\n"), type: "text" }] };
				} catch (error) {
					return jsonText({
						error: error instanceof Error ? error.message : String(error),
						targetId,
					});
				}
			}

			if (op !== "act") {
				return jsonText({ error: `invalid_a11y_op:${op}`, targetId });
			}

			const parsedAction = deviceA11yActionSchema.safeParse(input.action ?? "click");
			if (!parsedAction.success) {
				return jsonText({ error: "invalid_a11y_action", targetId });
			}

			for (const check of [
				evaluateCallerAuthorization(invocation, gateway.config, false),
				evaluateHumanYieldFence(located.target),
				evaluateTargetAppFence(located.target.activeApp, gateway.config),
			]) {
				if (!check.allowed) {
					await recordA11yAudit(
						context,
						invocation,
						"denied",
						targetId,
						check.reason,
						check.detail === undefined ? undefined : { detail: check.detail },
					);
					return jsonText({ detail: check.detail, error: check.reason, targetId });
				}
			}

			const rawSelector: Record<string, unknown> = {
				...(typeof input.selector === "object" && input.selector !== null ? input.selector : {}),
				...(typeof input.role === "string" ? { role: input.role } : {}),
				...(typeof input.query === "string" ? { textContains: input.query } : {}),
				...(typeof input.resourceId === "string" ? { resourceId: input.resourceId } : {}),
			};
			const selectorParsed =
				Object.keys(rawSelector).length > 0
					? deviceUiSelectorSchema.safeParse(rawSelector)
					: undefined;
			if (selectorParsed !== undefined && !selectorParsed.success) {
				return jsonText({
					error: "invalid_a11y_selector",
					issues: selectorParsed.error.issues,
					targetId,
				});
			}

			const targetRef =
				typeof input.targetRef === "string" && /^#[0-9]+$/u.test(input.targetRef.trim())
					? input.targetRef.trim()
					: undefined;
			if (targetRef === undefined && selectorParsed === undefined) {
				return jsonText({
					error: "a11y_locator_required",
					hint: "Provide targetRef (e.g. '#3') or selector / query / role / resourceId.",
					targetId,
				});
			}

			const step: DeviceActionStep = {
				action: parsedAction.data,
				...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
					? { durationMs: Math.max(0, Math.min(10_000, Math.trunc(input.durationMs))) }
					: {}),
				kind: "a11y",
				...(selectorParsed?.success ? { selector: selectorParsed.data } : {}),
				...(targetRef === undefined ? {} : { targetRef }),
				...(typeof input.text === "string" ? { text: input.text } : {}),
			};

			try {
				const settleMs =
					typeof input.settleMs === "number" && Number.isFinite(input.settleMs)
						? Math.max(0, Math.min(5_000, Math.trunc(input.settleMs)))
						: 120;
				const returnTreeAfter = input.returnTreeAfter !== false;
				const outcome = await gateway.act(
					{
						observeAfter: false,
						settleMs,
						steps: [step],
						targetId,
						yieldOnHumanInput: input.yieldOnHumanInput !== false,
					},
					invocation.signal,
				);
				await recordA11yAudit(
					context,
					invocation,
					outcome.ok ? "ok" : "failed",
					targetId,
					outcome.abortedReason,
					{
						a11yAction: parsedAction.data,
						ok: outcome.ok,
						...(targetRef === undefined ? {} : { targetRef }),
					},
				);
				if (!outcome.ok || !returnTreeAfter) {
					return jsonText(outcome);
				}
				const postSnap = await gateway.observe(
					{
						fastCapture: false,
						includeFrame: false,
						includeUiTree: true,
						maxUiNodes,
						somGrid: false,
						targetId,
					},
					invocation.signal,
				);
				const summary = JSON.stringify({
					action: parsedAction.data,
					completedSteps: outcome.completedSteps,
					ok: true,
					targetId,
				});
				return {
					content: [
						{
							text: `${summary}\n\nUpdated UI hierarchy:\n${formatCompactUiTree(postSnap.uiNodes ?? [])}`,
							type: "text",
						},
					],
				};
			} catch (error) {
				return jsonText({
					error: error instanceof Error ? error.message : String(error),
					targetId,
				});
			}
		},
		modelName: DEVICE_A11Y_MODEL_NAME,
		name: DEVICE_A11Y_TOOL,
		parameters: {
			properties: {
				action: {
					description:
						"Semantic accessibility action when op='act' (click | long_click | focus | set_text | clear_text | scroll_forward | scroll_backward | expand | collapse | select).",
					enum: [
						"click",
						"long_click",
						"focus",
						"set_text",
						"clear_text",
						"scroll_forward",
						"scroll_backward",
						"expand",
						"collapse",
						"select",
					],
					type: "string",
				},
				durationMs: {
					description: "Optional hold/scroll duration in milliseconds.",
					maximum: 10_000,
					minimum: 0,
					type: "integer",
				},
				fresh: {
					description:
						"Fetch a fresh accessibility hierarchy instead of cached snapshot (default true).",
					type: "boolean",
				},
				interactiveOnly: {
					description: "Filter returned nodes to interactive widgets only.",
					type: "boolean",
				},
				maxNodes: {
					description: "Maximum accessibility nodes to extract (1-250, default 120).",
					maximum: 250,
					minimum: 1,
					type: "integer",
				},
				op: {
					description:
						"'tree' = inspect full accessibility hierarchy; 'query' = filter nodes by query/role/resourceId/selector; 'act' = execute semantic accessibility action.",
					enum: ["tree", "query", "act"],
					type: "string",
				},
				query: {
					description:
						"Case-insensitive substring match against label, value, description, or resourceId.",
					type: "string",
				},
				resourceId: {
					description: "Substring match against Android resource-id or Linux accessible-id.",
					type: "string",
				},
				returnTreeAfter: {
					description:
						"Return refreshed text-only UI tree after op='act' completes (default true).",
					type: "boolean",
				},
				role: {
					description:
						"Filter or match exact normalized widget role (e.g. button, textbox, checkbox, scroll_area).",
					type: "string",
				},
				selector: {
					description:
						"Structured UI selector ({ role, textContains, labelContains, resourceId, checked, selected, focused, enabled, editable, scrollable, index }).",
					type: "object",
				},
				settleMs: {
					description: "Milliseconds to wait after op='act' before refreshing tree (default 120).",
					maximum: 5_000,
					minimum: 0,
					type: "integer",
				},
				targetId: {
					description:
						"Target ID from device_list (optional when exactly one target is connected).",
					type: "string",
				},
				targetRef: {
					description: "Element #ref from a previous observation or query (e.g. '#4').",
					type: "string",
				},
				text: {
					description: "Text payload when op='act' and action='set_text' (supports CJK / Unicode).",
					type: "string",
				},
				yieldOnHumanInput: {
					description: "Abort if physical human pointer activity is detected (default true).",
					type: "boolean",
				},
			},
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "chat",
			timeoutMs: 30_000,
		},
		requiredPermissions: ["tools", "audit.write"],
	};

	context.tools.register(a11yTool);
}
