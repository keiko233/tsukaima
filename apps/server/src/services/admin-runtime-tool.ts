import type { RestartMode } from "@tsukaima/contracts";
import type {
	AuthChain,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import type { Logger } from "../logging.ts";
import {
	RUNTIME_RESTART_DEFAULT_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_REASON_LENGTH,
	type AdminRuntimeRestartPort,
} from "./admin-runtime-tools.ts";
import { adaptDurableToolRegistration } from "./tool-registration-adapter.ts";

export const ADMIN_RUNTIME_TOOL_NAME = "admin_runtime";

export interface AdminRuntimeToolOptions {
	readonly gate: ToolPolicyGate;
	readonly logger: Logger;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	readonly restart: AdminRuntimeRestartPort;
}

function sanitizeRuntimeArgs(args: Readonly<JsonObject>): JsonValue {
	return {
		action: typeof args.action === "string" ? args.action : "unknown",
		...(typeof args.mode === "string" ? { mode: args.mode } : {}),
		...(typeof args.delaySeconds === "number" ? { delaySeconds: args.delaySeconds } : {}),
		...(typeof args.reason === "string"
			? { reason: args.reason.slice(0, RUNTIME_RESTART_MAX_REASON_LENGTH) }
			: {}),
	};
}

function resolveRequestedBy(chain: AuthChain): string {
	const chatKind = chain.principal.chatKind ?? "internal";
	if (chatKind === "webui") return "webui-admin";
	if (chatKind === "workspace") return "workspace-admin";
	if (chain.principal.id !== null) return `${chain.principal.kind}:${chain.principal.id}`;
	return "admin";
}

export function createAdminRuntimeToolRegistration(
	options: AdminRuntimeToolOptions,
): DurableToolRegistration {
	return adaptDurableToolRegistration({
		name: ADMIN_RUNTIME_TOOL_NAME,
		surface: "both",
		tool: {
			name: ADMIN_RUNTIME_TOOL_NAME,
			description:
				"Admin-only runtime lifecycle control: restart, status, or cancel scheduled restart.",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["restart", "status", "cancel"] },
					delaySeconds: { type: "number" },
					mode: { type: "string", enum: ["graceful", "immediate"] },
					reason: { type: "string" },
				},
				required: ["action"],
			},
			execute: async (rawArgs, ctx) => {
				const args = (rawArgs ?? {}) as JsonObject;
				const action = typeof args.action === "string" ? args.action : "";
				const chain = await options.resolveAuthChain(ctx.conversationId);
				const gateReq: ToolGateRequest = {
					chain,
					toolName: ADMIN_RUNTIME_TOOL_NAME,
					canonicalToolName: ADMIN_RUNTIME_TOOL_NAME,
					action,
					args,
					requiredCapabilities: ["admin.runtime"],
					requiresAdmin: true,
					actorKind: "agent",
					...(chain.principal.sessionId !== undefined
						? { originSessionId: chain.principal.sessionId }
						: {}),
					sanitizeArgsForAudit: sanitizeRuntimeArgs,
				};
				const decision = await options.gate.evaluate(gateReq);
				if (!decision.allowed) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									ok: false,
									error: decision.code,
									reason: decision.reason ?? "denied",
								}),
							},
						],
					};
				}

				const startMs = Date.now();
				try {
					if (action === "status") {
						const status = await options.restart.status();
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { pending: status !== null },
						});
						return { content: [{ type: "text", text: JSON.stringify({ ok: true, status }) }] };
					}

					if (action === "cancel") {
						const reason =
							typeof args.reason === "string"
								? args.reason.slice(0, RUNTIME_RESTART_MAX_REASON_LENGTH)
								: undefined;
						const cancelled = await options.restart.cancel(reason);
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { cancelled },
						});
						return { content: [{ type: "text", text: JSON.stringify({ ok: true, cancelled }) }] };
					}

					if (action === "restart") {
						const rawDelay =
							typeof args.delaySeconds === "number" && Number.isFinite(args.delaySeconds)
								? Math.trunc(args.delaySeconds)
								: RUNTIME_RESTART_DEFAULT_DELAY_SECONDS;
						if (rawDelay < 0 || rawDelay > RUNTIME_RESTART_MAX_DELAY_SECONDS) {
							throw new Error(
								`delaySeconds must be between 0 and ${RUNTIME_RESTART_MAX_DELAY_SECONDS}`,
							);
						}
						const reason =
							typeof args.reason === "string"
								? args.reason.trim().slice(0, RUNTIME_RESTART_MAX_REASON_LENGTH)
								: undefined;
						const requestedMode = args.mode === "immediate" ? "immediate" : "graceful";
						const mode: RestartMode = "restart";
						const status = await options.restart.schedule({
							delaySeconds: rawDelay,
							mode,
							requestedBy: resolveRequestedBy(chain),
							...(reason !== undefined && reason.length > 0 ? { reason } : {}),
						});
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: {
								mode,
								requestedMode,
								delaySeconds: rawDelay,
								...(typeof status.id === "string" ? { restartId: status.id } : {}),
							},
						});
						return { content: [{ type: "text", text: JSON.stringify({ ok: true, status }) }] };
					}

					throw new Error(`Unsupported admin_runtime action "${action}"`);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					options.logger.warn("admin_runtime execution failed", { action, error: message });
					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok: false,
						durationMs: Date.now() - startMs,
						reason: message,
					});
					return {
						content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
					};
				}
			},
		},
	});
}
