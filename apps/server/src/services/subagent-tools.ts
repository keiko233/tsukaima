import type {
	AgentProfile,
	AuthChain,
	DurableExtension,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	SubagentBus,
	SubagentContextMode,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import {
	adaptDurableToolRegistration,
	type AdaptedToolInput,
} from "./tool-registration-adapter.ts";

export const SUBAGENT_TOOLS_EXTENSION_NAME = "tsukaima-subagent-tools";
export const SUBAGENT_TOOL_NAMES = [
	"agent_spawn",
	"agent_status",
	"agent_steer",
	"agent_stop",
] as const;

export interface SubagentToolsOptions {
	readonly bus: SubagentBus;
	readonly gate: ToolPolicyGate;
	readonly parentProfile: AgentProfile;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
}

function sanitizeSubagentArgs(args: Readonly<JsonObject>): JsonValue {
	return {
		...(typeof args.profileId === "string" ? { profileId: args.profileId } : {}),
		...(typeof args.runId === "string" ? { runId: args.runId } : {}),
		...(typeof args.contextMode === "string" ? { contextMode: args.contextMode } : {}),
		...(typeof args.title === "string" ? { title: args.title.slice(0, 120) } : {}),
		...(typeof args.task === "string" ? { taskLength: args.task.length } : {}),
	};
}

export function createSubagentToolsExtension(options: SubagentToolsOptions): DurableExtension {
	const inputs: AdaptedToolInput[] = [
		{
			name: "agent_spawn",
			surface: "both",
			tool: {
				name: "agent_spawn",
				description:
					"Spawn a scoped subagent under the current AuthChain with monotonic capability attenuation.",
				parameters: {
					type: "object",
					properties: {
						profileId: { type: "string" },
						task: { type: "string" },
						title: { type: "string" },
						contextMode: { type: "string", enum: ["standalone", "lineage-only", "fork"] },
						maxSteps: { type: "number" },
						maxDurationMs: { type: "number" },
					},
					required: ["profileId", "task"],
				},
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
					const task = typeof args.task === "string" ? args.task.trim() : "";
					const chain = await options.resolveAuthChain(ctx.conversationId);
					const gateReq: ToolGateRequest = {
						chain,
						toolName: "agent_spawn",
						canonicalToolName: "agent_spawn",
						action: profileId,
						args,
						requiredCapabilities: ["subagent.spawn"],
						actorKind: "agent",
						...(chain.principal.sessionId !== undefined
							? { originSessionId: chain.principal.sessionId }
							: {}),
						sanitizeArgsForAudit: sanitizeSubagentArgs,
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
						if (profileId.length === 0 || task.length === 0) {
							throw new Error("profileId and task are required");
						}
						const contextMode: SubagentContextMode | undefined =
							args.contextMode === "standalone" ||
							args.contextMode === "lineage-only" ||
							args.contextMode === "fork"
								? args.contextMode
								: undefined;
						const snapshot = options.bus.spawn({
							parentChain: chain,
							parentProfile: options.parentProfile,
							profileId,
							task,
							...(typeof args.title === "string" && args.title.trim().length > 0
								? { title: args.title.trim() }
								: {}),
							...(contextMode !== undefined ? { contextMode } : {}),
							...(typeof args.maxSteps === "number" || typeof args.maxDurationMs === "number"
								? {
										budgetOverride: {
											...(typeof args.maxSteps === "number" ? { maxSteps: args.maxSteps } : {}),
											...(typeof args.maxDurationMs === "number"
												? { maxDurationMs: args.maxDurationMs }
												: {}),
										},
									}
								: {}),
						});
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { runId: snapshot.runId, profileId: snapshot.profileId },
						});
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: true, run: snapshot }) }],
						};
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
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
		},
		{
			name: "agent_status",
			surface: "both",
			tool: {
				name: "agent_status",
				description:
					"Inspect status of active or completed subagents spawned in this conversation.",
				parameters: {
					type: "object",
					properties: {
						runId: { type: "string" },
						includeCompleted: { type: "boolean" },
					},
				},
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const chain = await options.resolveAuthChain(ctx.conversationId);
					const runs = options.bus.status(chain, {
						...(typeof args.runId === "string" && args.runId.length > 0
							? { runId: args.runId }
							: {}),
						...(args.includeCompleted === true ? { includeCompleted: true } : {}),
					});
					return { content: [{ type: "text", text: JSON.stringify({ ok: true, runs }) }] };
				},
			},
		},
		{
			name: "agent_steer",
			surface: "both",
			tool: {
				name: "agent_steer",
				description: "Send a steering or follow-up instruction to a running descendant subagent.",
				parameters: {
					type: "object",
					properties: {
						runId: { type: "string" },
						message: { type: "string" },
						mode: { type: "string", enum: ["steer", "follow_up"] },
					},
					required: ["runId", "message"],
				},
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const runId = typeof args.runId === "string" ? args.runId : "";
					const message = typeof args.message === "string" ? args.message : "";
					const mode = args.mode === "follow_up" ? "follow_up" : "steer";
					const chain = await options.resolveAuthChain(ctx.conversationId);
					try {
						const steered = options.bus.steer(chain, runId, message, mode);
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: steered, runId }) }],
						};
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: msg }) }] };
					}
				},
			},
		},
		{
			name: "agent_stop",
			surface: "both",
			tool: {
				name: "agent_stop",
				description:
					"Abort a running descendant subagent and cascade cancellation to its children.",
				parameters: {
					type: "object",
					properties: {
						runId: { type: "string" },
						reason: { type: "string" },
					},
					required: ["runId"],
				},
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const runId = typeof args.runId === "string" ? args.runId : "";
					const reason = typeof args.reason === "string" ? args.reason : "stopped_by_parent";
					const chain = await options.resolveAuthChain(ctx.conversationId);
					try {
						const stopped = options.bus.stop(chain, runId, reason);
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: stopped, runId }) }],
						};
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: msg }) }] };
					}
				},
			},
		},
	];
	const tools: DurableToolRegistration[] = inputs.map(adaptDurableToolRegistration);

	return {
		name: SUBAGENT_TOOLS_EXTENSION_NAME,
		tools,
	};
}
