import type { JsonObject } from "../model-types.ts";
import { currentAgentId, isMixedSteerPrincipal, taintAuthChain } from "./auth-chain.ts";
import type { ToolPolicyGate } from "./tool-policy-gate.ts";
import type {
	AgentMessage,
	AgentProfile,
	AgentRunResult,
	AgentRunStatus,
	AgentSteerMessage,
	AgentStepContext,
	AgentStepOutput,
	AgentToolCallContext,
	AgentToolDefinition,
	AgentToolExecutionResult,
	AuthChain,
	ToolGateRequest,
} from "./types.ts";

export type AgentModelStepFn = (ctx: AgentStepContext) => Promise<AgentStepOutput>;

export interface AgentBaseRunInput {
	readonly profile: AgentProfile;
	readonly chain: AuthChain;
	readonly initialMessages: readonly AgentMessage[];
	readonly tools: ReadonlyMap<string, AgentToolDefinition>;
	readonly modelStep: AgentModelStepFn;
	readonly gate: ToolPolicyGate;
	readonly parentSignal?: AbortSignal | undefined;
	readonly onHeartbeat?:
		| ((info: { readonly agentId: string; readonly step: number }) => Promise<void> | void)
		| undefined;
	readonly now?: (() => number) | undefined;
}

export interface AgentRunHandle {
	readonly agentId: string;
	readonly controller: AbortController;
	readonly enqueueSteer: (msg: AgentSteerMessage) => void;
	readonly forceTaint: (reason: string) => void;
	readonly promise: Promise<AgentRunResult>;
	readonly getCurrentChain: () => AuthChain;
	readonly getSteps: () => number;
	readonly getToolCalls: () => number;
}

function deepFreezeJson<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		for (const item of value) {
			deepFreezeJson(item);
		}
		return Object.freeze(value);
	}
	for (const val of Object.values(value as Record<string, unknown>)) {
		deepFreezeJson(val);
	}
	return Object.freeze(value);
}

async function withStepTimeout<T>(
	timeoutMs: number,
	signal: AbortSignal,
	fn: () => Promise<T>,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			fn(),
			new Promise<never>((_, reject) => {
				if (signal.aborted) {
					reject(new Error("agent_aborted"));
					return;
				}
				onAbort = () => reject(new Error("agent_aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(() => {
					reject(new Error(`agent_step_timeout:${timeoutMs}`));
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Composable agent execution kernel.
 * Runs a bounded turn loop with AbortController propagation, step timeout watchdog,
 * optional heartbeat callback, steer/follow_up draining with automatic mixed-steer tainting,
 * and the locked tool pipeline:
 *   beforeToolCall -> deepFreeze(args) -> ToolPolicyGate.evaluate -> execute -> afterToolCall -> Phase 2 audit
 */
export class AgentBase {
	start(input: AgentBaseRunInput): AgentRunHandle {
		const now = input.now ?? Date.now;
		const agentId = currentAgentId(input.chain);
		const controller = new AbortController();
		const steerQueue: AgentSteerMessage[] = [];
		let activeChain: AuthChain = input.chain;
		let steps = 0;
		let toolCalls = 0;

		const enqueueSteer = (msg: AgentSteerMessage): void => {
			if (isMixedSteerPrincipal(activeChain.principal, msg.senderPrincipal)) {
				activeChain = taintAuthChain(activeChain, "mixed_steer");
			}
			steerQueue.push(msg);
		};

		const forceTaint = (reason: string): void => {
			activeChain = taintAuthChain(activeChain, reason);
		};

		const promise = this.executeLoop(input, {
			agentId,
			controller,
			now,
			steerQueue,
			getChain: () => activeChain,
			incSteps: () => {
				steps += 1;
				return steps;
			},
			incToolCalls: () => {
				toolCalls += 1;
				return toolCalls;
			},
			getSteps: () => steps,
			getToolCalls: () => toolCalls,
		});

		return {
			agentId,
			controller,
			enqueueSteer,
			forceTaint,
			promise,
			getCurrentChain: () => activeChain,
			getSteps: () => steps,
			getToolCalls: () => toolCalls,
		};
	}

	async run(input: AgentBaseRunInput): Promise<AgentRunResult> {
		return this.start(input).promise;
	}

	private async executeLoop(
		input: AgentBaseRunInput,
		state: {
			readonly agentId: string;
			readonly controller: AbortController;
			readonly now: () => number;
			readonly steerQueue: AgentSteerMessage[];
			readonly getChain: () => AuthChain;
			readonly incSteps: () => number;
			readonly incToolCalls: () => number;
			readonly getSteps: () => number;
			readonly getToolCalls: () => number;
		},
	): Promise<AgentRunResult> {
		const { profile, gate, tools, parentSignal, onHeartbeat } = input;
		const startedAtMs = state.now();
		const messages: AgentMessage[] = [...input.initialMessages];
		let tokensUsed = 0;
		let lastOutput = "";
		let status: AgentRunStatus = "completed";
		let errorMessage: string | undefined;
		let timedOut = false;

		const onParentAbort = (): void => {
			state.controller.abort(parentSignal?.reason ?? "parent_aborted");
		};
		if (parentSignal !== undefined) {
			if (parentSignal.aborted) {
				state.controller.abort(parentSignal.reason ?? "parent_aborted");
			} else {
				parentSignal.addEventListener("abort", onParentAbort, { once: true });
			}
		}

		const maxDurationTimer = setTimeout(() => {
			timedOut = true;
			state.controller.abort("max_duration_exceeded");
		}, profile.budget.maxDurationMs);
		maxDurationTimer.unref?.();

		let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
		if (onHeartbeat !== undefined && (profile.budget.heartbeatIntervalMs ?? 0) > 0) {
			heartbeatTimer = setInterval(() => {
				void Promise.resolve(onHeartbeat({ agentId: state.agentId, step: state.getSteps() })).catch(
					() => undefined,
				);
			}, profile.budget.heartbeatIntervalMs);
			heartbeatTimer.unref?.();
		}

		try {
			while (true) {
				if (state.controller.signal.aborted) {
					status = timedOut ? "timed_out" : "aborted";
					break;
				}
				if (state.getSteps() >= profile.budget.maxSteps) {
					status = "budget_exhausted";
					break;
				}
				if (profile.budget.maxTokens !== undefined && tokensUsed >= profile.budget.maxTokens) {
					status = "budget_exhausted";
					break;
				}

				while (state.steerQueue.length > 0) {
					const next = state.steerQueue.shift();
					if (next !== undefined) {
						messages.push({ role: "user", content: next.message });
					}
				}

				const step = state.incSteps();
				const stepCtx: AgentStepContext = {
					agentId: state.agentId,
					profile,
					chain: state.getChain(),
					step,
					messages,
					signal: state.controller.signal,
				};

				let stepOutput: AgentStepOutput;
				try {
					for (const mw of profile.middleware) {
						if (mw.beforeModel !== undefined) {
							await mw.beforeModel(stepCtx);
						}
					}
					stepOutput = await withStepTimeout(
						profile.budget.stepTimeoutMs,
						state.controller.signal,
						() => input.modelStep(stepCtx),
					);
				} catch (error) {
					if (state.controller.signal.aborted) {
						status = timedOut ? "timed_out" : "aborted";
						break;
					}
					const msg = error instanceof Error ? error.message : String(error);
					if (msg.startsWith("agent_step_timeout:")) {
						status = "timed_out";
						errorMessage = msg;
						break;
					}
					let disposition: "retry" | "abort" | "continue" | undefined;
					for (const mw of profile.middleware) {
						if (mw.onStepError !== undefined) {
							const d = await mw.onStepError({
								agentId: state.agentId,
								profile,
								chain: state.getChain(),
								step,
								error,
							});
							if (d !== undefined) {
								disposition = d;
								break;
							}
						}
					}
					if (disposition === "retry" || disposition === "continue") {
						continue;
					}
					status = "failed";
					errorMessage = msg;
					break;
				}

				tokensUsed += stepOutput.tokensUsed ?? 0;
				if (stepOutput.text !== undefined) {
					lastOutput = stepOutput.text;
					messages.push({ role: "assistant", content: stepOutput.text });
				}

				const plannedCalls = stepOutput.toolCalls ?? [];
				if (plannedCalls.length === 0 || stepOutput.done === true) {
					if (state.steerQueue.length > 0 && !state.controller.signal.aborted) {
						continue;
					}
					status = "completed";
					break;
				}

				for (const call of plannedCalls) {
					if (state.controller.signal.aborted) {
						status = timedOut ? "timed_out" : "aborted";
						break;
					}
					state.incToolCalls();
					const result = await this.executeToolCall({
						agentId: state.agentId,
						profile,
						chain: state.getChain(),
						step,
						call,
						tools,
						gate,
						signal: state.controller.signal,
						now: state.now,
					});
					messages.push({
						role: "tool",
						toolCallId: call.id,
						toolName: call.name,
						content: result.content,
					});
				}
			}
		} finally {
			clearTimeout(maxDurationTimer);
			if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
			if (parentSignal !== undefined) {
				parentSignal.removeEventListener("abort", onParentAbort);
			}
		}

		return {
			agentId: state.agentId,
			profileId: profile.id,
			status,
			output: lastOutput,
			steps: state.getSteps(),
			toolCalls: state.getToolCalls(),
			tokensUsed,
			durationMs: Math.max(0, state.now() - startedAtMs),
			tainted: state.getChain().tainted,
			...(errorMessage !== undefined ? { error: errorMessage } : {}),
		};
	}

	private async executeToolCall(input: {
		readonly agentId: string;
		readonly profile: AgentProfile;
		readonly chain: AuthChain;
		readonly step: number;
		readonly call: {
			readonly id: string;
			readonly name: string;
			readonly action?: string | undefined;
			readonly args: JsonObject;
		};
		readonly tools: ReadonlyMap<string, AgentToolDefinition>;
		readonly gate: ToolPolicyGate;
		readonly signal: AbortSignal;
		readonly now: () => number;
	}): Promise<AgentToolExecutionResult> {
		const { agentId, profile, chain, step, call, tools, gate, signal, now } = input;
		const def = tools.get(call.name);
		if (def === undefined) {
			return {
				ok: false,
				content: `Tool "${call.name}" is not registered on profile "${profile.id}".`,
			};
		}
		if (profile.allowedTools !== undefined && !profile.allowedTools.includes(call.name)) {
			return {
				ok: false,
				content: `Tool "${call.name}" is not allowed on profile "${profile.id}".`,
			};
		}
		if (profile.disallowedTools !== undefined && profile.disallowedTools.includes(call.name)) {
			return {
				ok: false,
				content: `Tool "${call.name}" is disallowed on profile "${profile.id}".`,
			};
		}

		// Locked order: beforeToolCall -> deepFreeze(args) -> ToolPolicyGate.evaluate -> execute -> afterToolCall -> Phase 2 audit
		const toolCallCtx: AgentToolCallContext = {
			agentId,
			profile,
			chain,
			step,
			toolCall: call,
			args: structuredClone(call.args),
		};
		for (const mw of profile.middleware) {
			if (mw.beforeToolCall !== undefined) {
				await mw.beforeToolCall(toolCallCtx);
			}
		}

		const frozenArgs = deepFreezeJson(toolCallCtx.args);
		const gateRequest: ToolGateRequest = {
			chain,
			toolName: call.name,
			canonicalToolName: def.canonicalName ?? call.name,
			...(call.action !== undefined ? { action: call.action } : {}),
			args: frozenArgs,
			requiredCapabilities: def.requiredCapabilities,
			...(def.requiresAdmin !== undefined ? { requiresAdmin: def.requiresAdmin } : {}),
			...(def.requiresApproval !== undefined ? { requiresApproval: def.requiresApproval } : {}),
			...(def.sanitizeArgsForAudit !== undefined
				? { sanitizeArgsForAudit: def.sanitizeArgsForAudit }
				: {}),
			actorKind: "agent",
			...(chain.principal.sessionId !== undefined
				? { originSessionId: chain.principal.sessionId }
				: {}),
		};

		const decision = await gate.evaluate(gateRequest);
		if (!decision.allowed) {
			return {
				ok: false,
				content: `Tool "${call.name}" denied (${decision.code}): ${decision.reason ?? "policy denied"}`,
			};
		}

		const execStartMs = now();
		let result: AgentToolExecutionResult;
		try {
			result = await def.execute(frozenArgs, { chain, signal, step, agentId });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result = { ok: false, content: `Tool "${call.name}" threw error: ${message}` };
		}
		const durationMs = Math.max(0, now() - execStartMs);

		for (const mw of profile.middleware) {
			if (mw.afterToolCall !== undefined) {
				await mw.afterToolCall({
					agentId,
					profile,
					chain,
					step,
					toolCall: call,
					result,
					durationMs,
				});
			}
		}

		await gate.recordOutcome(decision.auditId, gateRequest, {
			ok: result.ok,
			durationMs,
			...(result.ok ? {} : { reason: result.content.slice(0, 240) }),
			...(result.outcomeMeta !== undefined ? { outcomeMeta: result.outcomeMeta } : {}),
		});

		return result;
	}
}
