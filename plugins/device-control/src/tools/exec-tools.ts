import { deviceExecRequestSchema } from "@tsukaima/contracts";
import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import type { CrossStepTaintFence } from "../cross-step-taint-fence.ts";
import { DEVICE_EXEC_MODEL_NAME, DEVICE_EXEC_TOOL } from "../manifest.ts";
import { evaluateCallerAuthorization } from "../policy-fence.ts";
import { evaluateExecModeGate, type ExecModeGateRequest } from "../safety/exec-mode-gate.ts";
import type { DeviceGatewayService } from "../ws-gateway.ts";

export interface RegisterExecToolOptions {
	readonly execModeGateProvider?:
		| ((targetId: string) => ExecModeGateRequest | undefined)
		| undefined;
	readonly taintFence?: CrossStepTaintFence | undefined;
}

const jsonText = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

async function recordExecAudit(
	context: PluginContext,
	invocation: ToolInvocationContext,
	result: "ok" | "denied" | "failed",
	targetId: string | undefined,
	reason?: string,
	payload?: Record<string, unknown>,
): Promise<void> {
	try {
		await context.audit?.record({
			action: DEVICE_EXEC_TOOL,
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

function resolveDefaultShellTargetId(
	input: Record<string, unknown>,
	gateway: DeviceGatewayService,
): string | undefined {
	if (typeof input.targetId === "string" && input.targetId.trim().length > 0) {
		return input.targetId.trim();
	}
	const shellTargets = gateway
		.listTargets()
		.filter((target) => target.capabilities.includes("shell"));
	if (shellTargets.length === 1) return shellTargets[0]?.targetId;
	const allTargets = gateway.listTargets();
	return allTargets.length === 1 ? allTargets[0]?.targetId : undefined;
}

export function registerDeviceExecTool(
	context: PluginContext,
	gateway: DeviceGatewayService,
	options?: RegisterExecToolOptions,
): void {
	const execTool: PluginTool = {
		description:
			"Execute a short guarded shell command on a connected shell-capable Linux device target. Prefer device_exec over pixel clicking for file, config, package, or process tasks; after mutating a file or service backing an open GUI window, explicitly reload/re-observe the GUI window before assuming visual state updated. For long-running tasks, use goal_start.",
		async execute(input, invocation) {
			if (!gateway.config.enabled) return jsonText({ error: "disabled" });
			if (!gateway.config.allowRemoteShell) {
				await recordExecAudit(
					context,
					invocation,
					"denied",
					typeof input.targetId === "string" ? input.targetId : undefined,
					"remote_shell_disabled",
				);
				return jsonText({ error: "remote_shell_disabled" });
			}

			const auth = evaluateCallerAuthorization(invocation, gateway.config, true);
			if (!auth.allowed) {
				await recordExecAudit(
					context,
					invocation,
					"denied",
					typeof input.targetId === "string" ? input.targetId : undefined,
					auth.reason,
				);
				return jsonText({ error: auth.reason });
			}

			if (gateway.listTargets().length === 0) {
				await gateway.refreshLocalProviders();
			}
			const targetId = resolveDefaultShellTargetId(input, gateway);
			if (targetId === undefined) {
				return jsonText({
					availableShellTargets: gateway
						.listTargets()
						.filter((t) => t.capabilities.includes("shell"))
						.map((t) => t.targetId),
					error: "target_id_required",
				});
			}

			const located = gateway.findTarget(targetId);
			if (located === null) {
				return jsonText({ error: `target_not_found:${targetId}` });
			}
			if (!located.target.capabilities.includes("shell")) {
				await recordExecAudit(
					context,
					invocation,
					"denied",
					targetId,
					"target_missing_shell_capability",
				);
				return jsonText({ error: "target_missing_shell_capability", targetId });
			}

			const parsed = deviceExecRequestSchema.safeParse({ ...input, targetId });
			if (!parsed.success) {
				return jsonText({ error: "invalid_exec_request", issues: parsed.error.issues });
			}

			const sessionId = invocation.conversationId ?? invocation.senderPlatformId ?? "default";
			const taintDecision = options?.taintFence?.evaluateSink({
				actionKind: "device_exec",
				commandText: parsed.data.command,
				sessionId,
			});
			if (taintDecision !== undefined && !taintDecision.allowed) {
				const reason = taintDecision.reason ?? "taint_review_required";
				await recordExecAudit(
					context,
					invocation,
					"denied",
					targetId,
					reason,
					taintDecision.detail === undefined ? undefined : { detail: taintDecision.detail },
				);
				return jsonText({
					...(taintDecision.detail === undefined ? {} : { detail: taintDecision.detail }),
					error: reason,
					targetId,
				});
			}

			const gateReq = options?.execModeGateProvider?.(targetId);
			if (gateReq !== undefined) {
				const gate = evaluateExecModeGate(gateReq);
				if (!gate.allowed) {
					await recordExecAudit(context, invocation, "denied", targetId, gate.code, {
						detail: gate.reason,
						planeId: gate.planeId,
					});
					return jsonText({
						code: gate.code,
						detail: gate.reason,
						error: "exec_mode_gated",
						targetId,
					});
				}
			}

			try {
				const outcome = await gateway.exec(parsed.data, invocation.signal);
				await recordExecAudit(
					context,
					invocation,
					outcome.ok ? "ok" : "failed",
					targetId,
					outcome.ok ? undefined : `exit_code:${outcome.exitCode}`,
					{
						background: parsed.data.background,
						commandPreview: parsed.data.command.slice(0, 160),
						...(parsed.data.cwd === undefined ? {} : { cwd: parsed.data.cwd }),
						durationMs: outcome.durationMs,
						exitCode: outcome.exitCode,
					},
				);
				return jsonText(outcome);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				await recordExecAudit(context, invocation, "failed", targetId, reason, {
					commandPreview: parsed.data.command.slice(0, 160),
				});
				return jsonText({ error: reason, targetId });
			}
		},
		modelName: DEVICE_EXEC_MODEL_NAME,
		name: DEVICE_EXEC_TOOL,
		parameters: {
			properties: {
				background: {
					description:
						"Detach the command in the background with nohup and return its spawned PID immediately (default false).",
					type: "boolean",
				},
				command: {
					description: "POSIX/bash command line to execute on the remote Linux host.",
					type: "string",
				},
				cwd: {
					description: "Optional working directory on the remote Linux host.",
					type: "string",
				},
				env: {
					additionalProperties: { type: "string" },
					description: "Optional environment variable overrides (key -> value).",
					type: "object",
				},
				stdin: {
					description: "Optional UTF-8 standard input payload passed to the command.",
					type: "string",
				},
				targetId: {
					description:
						"Shell-capable Linux target ID from device_list (optional when exactly one shell-capable Linux target is connected).",
					type: "string",
				},
				timeoutMs: {
					description: "Command timeout in milliseconds (200-120000, default 15000).",
					maximum: 120_000,
					minimum: 200,
					type: "integer",
				},
			},
			required: ["command"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "chat",
			timeoutMs: 125_000,
		},
		requiredPermissions: ["tools", "audit.write"],
	};

	context.tools.register(execTool);
}
