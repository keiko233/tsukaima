import { isPlainObject } from "es-toolkit";
import {
	DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS,
	devicePreviewFrameRequestSchema,
	deviceSshAgentInstallCommandInputSchema,
	deviceSshAgentInstallCommandSchema,
	deviceTakeoverLeaseRequestSchema,
	type DevicePreviewFrameResponse,
} from "@tsukaima/contracts";
import type { PluginContext } from "@tsukaima/sdk";
import type { AgentInstallCommand, DeviceAgentInstallIngress } from "./agent-install-ingress.ts";
import { registerFastPathRpcHandlers } from "./fast-path-rpc-handlers.ts";
import type { DeviceFrameHub } from "./frame-hub.ts";
import type { HostAdbManager } from "./host-adb-manager.ts";
import type { HostSshManager } from "./host-ssh-manager.ts";
import { executeAdminTakeoverAct } from "./live-console-ingress.ts";
import { formatCompactUiTree, ingestObservationResult } from "./media-ingest.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

export function renderDeviceTurnContextHint(gateway: DeviceGatewayService): string | undefined {
	if (!gateway.config.enabled) return undefined;
	const targets = gateway.listTargets();
	const events = gateway.recentEvents(4);
	if (targets.length === 0 && events.length === 0) return undefined;

	const hasShell =
		gateway.config.allowRemoteShell &&
		targets.some((target) => target.capabilities.includes("shell"));
	const toolList = hasShell
		? "device_list, device_observe, device_a11y, device_act, device_ground_and_act, device_servo_drag, device_exec, device_watch, device_policy (compat: device_autopilot)"
		: "device_list, device_observe, device_a11y, device_act, device_ground_and_act, device_servo_drag, device_watch, device_policy (compat: device_autopilot)";

	const lines: string[] = [
		`Embodied device control available via tool_search (load ${toolList}; prefer device_a11y for fast semantic UI queries/actions, use normalized [0, 1000] coordinates or #ref IDs, and check Memory VFS / skills before operating unfamiliar apps or games):`,
		`Routing: use direct device_* calls in Chat only for 1-2 quick inspection or atomic actions; for multi-step workflows, games, waiting/polling, or sustained UI interaction, call goal_start({ adapterKind: "device", targetId, objective }) instead of looping device_observe/device_act in Chat.`,
	];
	for (const target of targets.slice(0, 6)) {
		const app =
			target.activeApp?.title ?? target.activeApp?.packageName ?? target.activeApp?.appId ?? "idle";
		const autopilot =
			target.autopilot?.active === true ? ` [action-policy: ${target.autopilot.goal ?? "on"}]` : "";
		const humanYield =
			target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > Date.now()
				? " [human-takeover]"
				: "";
		lines.push(
			`- target="${target.targetId}" (${target.platform}, ${target.resolution.width}x${target.resolution.height}, app="${app}", caps=${target.capabilities.join(",")})${autopilot}${humanYield}`,
		);
	}
	for (const ev of events) {
		lines.push(`- event[${ev.kind}] on ${ev.targetId}: ${ev.detail}`);
	}
	const joined = lines.join("\n");
	return joined.length <= DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS
		? joined
		: joined.slice(0, DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS);
}

export function registerDeviceControlRpc(
	context: PluginContext,
	gateway: DeviceGatewayService,
	hostAdb?: HostAdbManager,
	hostSsh?: HostSshManager,
	frameHub?: DeviceFrameHub,
	agentInstallIngress?: DeviceAgentInstallIngress,
): void {
	registerFastPathRpcHandlers(context, gateway);

	context.rpc.register("snapshot", () => gateway.snapshot());

	context.rpc.register("turnContext", () => ({
		text: renderDeviceTurnContextHint(gateway) ?? null,
	}));

	context.rpc.register("goalObserve", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
		if (targetId.length === 0) throw new Error("targetId is required");
		const conversationId =
			typeof record.conversationId === "string" && record.conversationId.trim().length > 0
				? record.conversationId.trim()
				: undefined;
		const observation = await gateway.observe(
			{
				includeFrame: true,
				includeUiTree: true,
				maxUiNodes: 200,
				somGrid: true,
				targetId,
			},
			AbortSignal.timeout(25_000),
		);
		const compactTree =
			observation.compactTree ??
			(observation.uiNodes === undefined ? undefined : formatCompactUiTree(observation.uiNodes));
		if (observation.frame === undefined) {
			return {
				...observation,
				...(compactTree === undefined ? {} : { compactTree }),
			};
		}
		const lastActionTrail = gateway.consumeOrPeekActionTrail(targetId);
		const ingested = await ingestObservationResult(context, observation, true, conversationId, {
			...(lastActionTrail === undefined ? {} : { lastActionTrail }),
			somGrid: true,
		});
		const inlineImage = ingested.toolResult.images?.[0];
		return {
			...observation,
			...(compactTree === undefined ? {} : { compactTree }),
			...(inlineImage === undefined
				? {}
				: {
						frame: {
							...observation.frame,
							base64Data: inlineImage.data,
							mimeType: inlineImage.mimeType,
							somAnnotated: true,
						},
					}),
			...(ingested.mediaRecord === undefined ? {} : { mediaId: ingested.mediaRecord.id }),
		};
	});

	context.rpc.register("stopActionPolicy", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
		if (targetId.length === 0) throw new Error("targetId is required");
		const executionId =
			typeof record.executionId === "string" && record.executionId.trim().length > 0
				? record.executionId.trim()
				: undefined;
		return await gateway.autopilot({
			action: "stop",
			...(executionId === undefined ? {} : { executionId }),
			fps: 2,
			maxDurationMs: 30_000,
			targetId,
			yieldOnHumanInput: true,
		});
	});

	context.rpc.register("emergencyStop", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId =
			typeof record.targetId === "string" && record.targetId.trim().length > 0
				? record.targetId.trim()
				: undefined;
		const clearWatchers = record.clearWatchers === true;
		const result = await gateway.emergencyStop(targetId, clearWatchers);
		return { ok: true, ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("disconnectNode", (input) => {
		const record = isPlainObject(input) ? input : {};
		const nodeId = typeof record.nodeId === "string" ? record.nodeId.trim() : "";
		if (nodeId.length === 0) throw new Error("nodeId is required");
		const disconnected = gateway.disconnectNode(nodeId);
		return { disconnected, snapshot: gateway.snapshot() };
	});

	context.rpc.register("tokens.list", async () => {
		if (context.ingress === undefined) return [];
		return Array.from(await context.ingress.listTokens());
	});

	context.rpc.register("tokens.issue", async (input) => {
		if (context.ingress === undefined) {
			throw new Error("Host ingress token registry is unavailable");
		}
		const record = isPlainObject(input) ? input : {};
		const name = typeof record.name === "string" ? record.name.trim() : "";
		if (name.length === 0) throw new Error("Token name is required");
		const expiresInDays =
			typeof record.expiresInDays === "number" &&
			Number.isInteger(record.expiresInDays) &&
			record.expiresInDays >= 1
				? record.expiresInDays
				: undefined;
		return await context.ingress.issueToken({
			...(expiresInDays === undefined ? {} : { expiresInDays }),
			name,
		});
	});

	context.rpc.register("tokens.revoke", async (input) => {
		if (context.ingress === undefined) return { disconnectedNodes: 0, revoked: false };
		const record = isPlainObject(input) ? input : {};
		const tokenId = typeof record.tokenId === "string" ? record.tokenId.trim() : "";
		if (tokenId.length === 0) throw new Error("tokenId is required");
		const revoked = await context.ingress.revokeToken(tokenId);
		const disconnectedNodes = revoked ? gateway.disconnectNodesByTokenId(tokenId) : 0;
		return { disconnectedNodes, revoked, snapshot: gateway.snapshot() };
	});

	context.rpc.register("adb.status", async () => {
		if (hostAdb === undefined) {
			throw new Error("Built-in Host ADB manager is not initialized");
		}
		return await hostAdb.status();
	});

	context.rpc.register("adb.pair", async (input) => {
		if (hostAdb === undefined) {
			throw new Error("Built-in Host ADB manager is not initialized");
		}
		const result = await hostAdb.pair(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("adb.connect", async (input) => {
		if (hostAdb === undefined) {
			throw new Error("Built-in Host ADB manager is not initialized");
		}
		const result = await hostAdb.connect(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("adb.disconnect", async (input) => {
		if (hostAdb === undefined) {
			throw new Error("Built-in Host ADB manager is not initialized");
		}
		const result = await hostAdb.disconnect(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("ssh.status", async () => {
		if (hostSsh === undefined) {
			throw new Error("Built-in Host Linux SSH manager is not initialized");
		}
		return await hostSsh.status();
	});

	context.rpc.register("ssh.connect", async (input) => {
		if (hostSsh === undefined) {
			throw new Error("Built-in Host Linux SSH manager is not initialized");
		}
		const result = await hostSsh.connect(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("ssh.disconnect", async (input) => {
		if (hostSsh === undefined) {
			throw new Error("Built-in Host Linux SSH manager is not initialized");
		}
		const result = await hostSsh.disconnect(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("ssh.waydroid", async (input) => {
		if (hostSsh === undefined) {
			throw new Error("Built-in Host Linux SSH manager is not initialized");
		}
		const result = await hostSsh.waydroid(input);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("ssh.agent", async (input) => {
		if (hostSsh === undefined) {
			throw new Error("Built-in Host Linux SSH manager is not initialized");
		}
		const result = await hostSsh.manageNativeAgent(input, context);
		return { ...result, snapshot: gateway.snapshot() };
	});

	context.rpc.register("ssh.agentInstallCommand", async (input): Promise<AgentInstallCommand> => {
		if (agentInstallIngress === undefined) {
			throw new Error("Device agent install ingress is not initialized");
		}
		const parsed = deviceSshAgentInstallCommandInputSchema.parse(isPlainObject(input) ? input : {});
		const issued = agentInstallIngress.issue(parsed);
		return deviceSshAgentInstallCommandSchema.parse(issued);
	});

	context.rpc.register("preview.frame", async (input): Promise<DevicePreviewFrameResponse> => {
		if (frameHub === undefined) {
			throw new Error("DeviceFrameHub is not initialized");
		}
		const parsed = devicePreviewFrameRequestSchema.parse(isPlainObject(input) ? input : {});
		const captured = await frameHub.acquireFrame({
			...(parsed.bakeSom === undefined ? {} : { bakeSom: parsed.bakeSom }),
			fresh: parsed.fresh,
			...(parsed.includeUiTree === undefined ? {} : { includeUiTree: parsed.includeUiTree }),
			maxWidth: parsed.maxWidth,
			som: parsed.som,
			targetId: parsed.targetId,
		});
		return {
			...captured.meta,
			...(captured.bytes === undefined
				? {}
				: { base64Data: Buffer.from(captured.bytes).toString("base64") }),
		};
	});

	context.rpc.register("preview.takeover", async (input) => {
		if (frameHub === undefined) {
			throw new Error("DeviceFrameHub is not initialized");
		}
		const parsed = deviceTakeoverLeaseRequestSchema.parse(isPlainObject(input) ? input : {});
		const lease = await frameHub.setTakeoverLease({
			active: parsed.active,
			leaseMs: parsed.leaseMs,
			...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
			targetId: parsed.targetId,
		});
		return { ...lease, snapshot: gateway.snapshot() };
	});

	context.rpc.register("preview.act", async (input) => {
		if (frameHub === undefined) {
			throw new Error("DeviceFrameHub is not initialized");
		}
		const outcome = await executeAdminTakeoverAct(context, gateway, frameHub, input);
		return {
			...(outcome.actResult === undefined ? {} : { actResult: outcome.actResult }),
			...(outcome.error === undefined ? {} : { error: outcome.error }),
			...(outcome.frame === undefined
				? {}
				: {
						frame: {
							...outcome.frame.meta,
							...(outcome.frame.bytes === undefined
								? {}
								: { base64Data: Buffer.from(outcome.frame.bytes).toString("base64") }),
						},
					}),
			...(outcome.humanOverrideUntilMs === undefined
				? {}
				: { humanOverrideUntilMs: outcome.humanOverrideUntilMs }),
			ok: outcome.ok,
			snapshot: gateway.snapshot(),
		};
	});
}
