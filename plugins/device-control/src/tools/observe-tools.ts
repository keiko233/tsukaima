import { deviceObserveOptionsSchema } from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolResult } from "@tsukaima/sdk";
import type { CrossStepTaintFence } from "../cross-step-taint-fence.ts";
import { formatCompactUiTree, ingestObservationResult } from "../media-ingest.ts";
import {
	DEVICE_LIST_MODEL_NAME,
	DEVICE_LIST_TOOL,
	DEVICE_OBSERVE_MODEL_NAME,
	DEVICE_OBSERVE_TOOL,
} from "../manifest.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";

const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

export function registerDeviceObserveTools(
	context: PluginContext,
	gateway: DeviceGatewayService,
	taintFence?: CrossStepTaintFence,
): void {
	const listTool: PluginTool = {
		description:
			"List connected desktop OS, Android scrcpy/ADB, and game device targets with their capabilities, screen resolutions, active app/window metadata, and autopilot/watcher status.",
		async execute() {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			await gateway.refreshLocalProviders();
			const snapshot = gateway.snapshot();
			return jsonText({
				activeAutopilots: snapshot.activeAutopilots,
				listenEndpoint: snapshot.listenEndpoint,
				recentEvents: snapshot.events.slice(-5),
				targets: gateway.listTargets(),
				watchers: snapshot.watchers.length,
			});
		},
		modelName: DEVICE_LIST_MODEL_NAME,
		name: DEVICE_LIST_TOOL,
		parameters: {
			properties: {},
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 4,
			surface: "chat",
			timeoutMs: 10_000,
		},
		requiredPermissions: ["tools"],
	};

	const observeTool: PluginTool = {
		description:
			'Capture a normalized [0, 1000] Set-of-Mark (SoM) viewport screenshot and structured accessibility/UI element tree (#1, #2, ...) from a connected desktop OS, Android device, or game window. Use only for single-shot inspection in Chat; do NOT poll device_observe in a multi-step or game loop—call goal_start({ adapterKind: "device", targetId, objective }) for sustained or multi-phase observation and control.',
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			let targets = gateway.listTargets();
			if (targets.length === 0) {
				await gateway.refreshLocalProviders();
				targets = gateway.listTargets();
			}
			const rawTargetId =
				typeof input.targetId === "string" && input.targetId.trim().length > 0
					? input.targetId.trim()
					: targets.length === 1
						? targets[0]?.targetId
						: undefined;
			if (rawTargetId === undefined) {
				return jsonText({
					availableTargets: targets.map((t) => t.targetId),
					error: targets.length === 0 ? "no_devices_connected" : "target_id_required",
				});
			}
			const parsed = deviceObserveOptionsSchema.safeParse({
				...input,
				targetId: rawTargetId,
			});
			if (!parsed.success) {
				return jsonText({ error: "invalid_observe_options", issues: parsed.error.issues });
			}
			try {
				const observation = await gateway.observe(parsed.data, invocation.signal);
				const sessionId = invocation.conversationId ?? invocation.senderPlatformId ?? "default";
				taintFence?.observeSurface({
					activeApp: observation.activeApp,
					compactTree:
						observation.compactTree ??
						(observation.uiNodes !== undefined
							? formatCompactUiTree(observation.uiNodes)
							: undefined),
					sessionId,
				});
				const includeInlineImage = input.includeInlineImage !== false;
				const lastActionTrail = gateway.consumeOrPeekActionTrail(rawTargetId);
				const targetResolution = gateway.findTarget(rawTargetId)?.target.resolution;
				const { toolResult } = await ingestObservationResult(
					context,
					observation,
					includeInlineImage,
					invocation.conversationId,
					{
						...(lastActionTrail === undefined ? {} : { lastActionTrail }),
						...(parsed.data.roi === undefined ? {} : { roi: parsed.data.roi }),
						somGrid: parsed.data.somGrid,
						...(targetResolution === undefined ? {} : { targetResolution }),
					},
				);
				return toolResult;
			} catch (error) {
				return jsonText({
					error: error instanceof Error ? error.message : String(error),
					targetId: rawTargetId,
				});
			}
		},
		modelName: DEVICE_OBSERVE_MODEL_NAME,
		name: DEVICE_OBSERVE_TOOL,
		parameters: {
			properties: {
				includeFrame: {
					description: "Capture and store a viewport screenshot in MediaStore (default true).",
					type: "boolean",
				},
				includeInlineImage: {
					description:
						"Attach the captured frame ephemerally for the current turn's vision model (default true; stored durably in MediaStore by mediaId).",
					type: "boolean",
				},
				includeUiTree: {
					description:
						"Extract structured accessibility/UI elements (#1, #2, ...) when supported (default true).",
					type: "boolean",
				},
				maxUiNodes: {
					description: "Maximum UI nodes to return (1-250, default 80).",
					maximum: 250,
					minimum: 1,
					type: "integer",
				},
				roi: {
					description:
						"Optional normalized [0, 1000] region of interest to zoom into (for example x: 200, y: 300, width: 400, height: 300). Returned grid numbers remain full-screen [0, 1000] coordinates.",
					properties: {
						height: { maximum: 1_000, minimum: 0, type: "number" },
						width: { maximum: 1_000, minimum: 0, type: "number" },
						x: { maximum: 1_000, minimum: 0, type: "number" },
						y: { maximum: 1_000, minimum: 0, type: "number" },
					},
					required: ["x", "y", "width", "height"],
					type: "object",
				},
				somGrid: {
					description:
						"Overlay a normalized [0, 1000] Set-of-Mark coordinate grid on screenshots (default true).",
					type: "boolean",
				},
				targetId: {
					description:
						"Target ID from device_list. Optional when exactly one device target is connected.",
					type: "string",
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
		requiredPermissions: ["tools", "media.write"],
	};

	context.tools.register(listTool);
	context.tools.register(observeTool);
}
