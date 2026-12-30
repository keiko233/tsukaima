import {
	createInitialGoalPipelineState,
	type GoalCheckpoint,
	type GoalPipelineNode,
	type GoalPipelineSpec,
	type GoalPipelineState,
	type GoalPipelineStepState,
	type GoalRecord,
} from "@tsukaima/contracts";
import type { GoalAdapter, GoalStepContext, GoalStepOutcome } from "../goal-adapter.ts";
import {
	boundPipelineOutput,
	evaluatePipelineCondition,
	extractPipelineJsonReply,
	getPipelinePath,
	mapPipelinePathPrefix,
	parseApprovalDecision,
	renderPipelineTemplate,
	type PipelineScope,
} from "./pipeline-expressions.ts";

/**
 * Literature Basis:
 * - RAC (arXiv:2605.03409): Deterministic error routing and retry accounting replace
 *   LLM-improvised recovery after mid-flow failures.
 * - IAL-Scan (arXiv:2607.01641) & MeterRouter (arXiv:2611.34327): Monotonic
 *   `maxNodeTransitions` bounds guarantee termination; zero-LLM nodes do not consume
 *   planner model turns.
 * - AsyncFC (arXiv:2605.15077) & Idempotency Is Not Recovery (arXiv:2611.23353):
 *   Poll nodes yield durable Goal waits (`nextRunAfterMs`) backed by atomic checkpoint
 *   updates rather than blocking shell sleeps.
 */
export interface GoalPipelineToolPort {
	invokeTool(input: {
		readonly args: Record<string, unknown>;
		readonly conversationId: string;
		readonly goal: GoalRecord;
		readonly signal: AbortSignal;
		readonly toolName: string;
	}): Promise<{
		readonly error?: string | undefined;
		readonly ok: boolean;
		readonly output: unknown;
	}>;
}

export interface PipelineGoalAdapterOptions {
	readonly now?: (() => number) | undefined;
	readonly toolPort: GoalPipelineToolPort;
}

function buildScope(spec: GoalPipelineSpec, state: GoalPipelineState): PipelineScope {
	return {
		inputs: spec.inputs,
		steps: state.steps,
		vars: state.vars,
	};
}

function findNode(spec: GoalPipelineSpec, nodeId: string): GoalPipelineNode | undefined {
	return spec.nodes.find((node) => node.id === nodeId);
}

function applyAssignments(
	vars: Record<string, unknown>,
	assign: Readonly<Record<string, string>> | undefined,
	output: unknown,
): Record<string, unknown> {
	if (assign === undefined) return vars;
	const next = { ...vars };
	for (const [varName, path] of Object.entries(assign)) {
		next[varName] = getPipelinePath(output, path);
	}
	return next;
}

function retryDelayMs(
	retry: {
		readonly backoffFactor: number;
		readonly backoffMs: number;
		readonly maxBackoffMs: number;
	},
	attempts: number,
): number {
	const raw = retry.backoffMs * retry.backoffFactor ** Math.max(0, attempts - 1);
	return Math.min(retry.maxBackoffMs, Math.max(0, Math.round(raw)));
}

function withPipelineCheckpoint(
	base: GoalCheckpoint,
	spec: GoalPipelineSpec,
	state: GoalPipelineState,
	note?: string,
): GoalCheckpoint {
	return {
		...base,
		pipeline: { spec, state },
		...(note === undefined ? {} : { note: note.slice(0, 1_024) }),
	};
}

function formatError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return raw.slice(0, 1_024);
}

export class PipelineGoalAdapter implements GoalAdapter {
	readonly kind = "pipeline";
	private readonly now: () => number;
	private readonly toolPort: GoalPipelineToolPort;

	constructor(options: PipelineGoalAdapterOptions) {
		this.now = options.now ?? Date.now;
		this.toolPort = options.toolPort;
	}

	async executeStep(context: GoalStepContext): Promise<GoalStepOutcome> {
		const pipeline = context.goal.checkpoint.pipeline;
		if (pipeline === undefined) {
			return {
				kind: "fail",
				modelTurnUsed: false,
				reason: "pipeline_spec_missing",
			};
		}

		const spec = pipeline.spec;
		let state: GoalPipelineState = structuredClone(
			pipeline.state ?? createInitialGoalPipelineState(spec),
		);
		let llmTurnUsed = false;

		const transitionTo = (nextNodeId: string | null, patch?: Partial<GoalPipelineState>): void => {
			state = {
				...state,
				...patch,
				currentNodeId: nextNodeId,
				status: nextNodeId === null ? "completed" : (patch?.status ?? "running"),
				transitions: state.transitions + 1,
			};
		};

		const failOrRoute = (
			node: GoalPipelineNode,
			onErrorTarget: string | undefined,
			errorMessage: string,
			stepPatch: GoalPipelineStepState,
		): GoalStepOutcome | "continue" => {
			state = {
				...state,
				steps: { ...state.steps, [node.id]: stepPatch },
			};
			if (onErrorTarget !== undefined) {
				state = {
					...state,
					vars: { ...state.vars, lastError: errorMessage, lastFailedNodeId: node.id },
				};
				transitionTo(onErrorTarget, { status: "running" });
				context.persistCheckpoint?.(
					withPipelineCheckpoint(
						context.goal.checkpoint,
						spec,
						state,
						`${node.id} -> ${onErrorTarget}`,
					),
				);
				return "continue";
			}
			state = { ...state, status: "failed" };
			return {
				checkpoint: withPipelineCheckpoint(context.goal.checkpoint, spec, state, errorMessage),
				kind: "fail",
				modelTurnUsed: llmTurnUsed,
				reason: `pipeline_node_failed:${node.id}:${errorMessage}`.slice(0, 512),
			};
		};

		while (true) {
			if (context.signal.aborted) {
				return {
					checkpoint: withPipelineCheckpoint(context.goal.checkpoint, spec, state, "aborted"),
					kind: "pause",
					modelTurnUsed: llmTurnUsed,
					reason: "pipeline_aborted",
				};
			}

			if (state.currentNodeId === null) {
				state = { ...state, status: "completed" };
				return {
					checkpoint: withPipelineCheckpoint(context.goal.checkpoint, spec, state, "completed"),
					kind: "complete",
					modelTurnUsed: llmTurnUsed,
					summary: `Pipeline completed (${state.transitions} transitions)`,
				};
			}

			if (state.transitions >= spec.maxNodeTransitions) {
				state = { ...state, status: "failed" };
				return {
					checkpoint: withPipelineCheckpoint(
						context.goal.checkpoint,
						spec,
						state,
						"max_node_transitions",
					),
					kind: "fail",
					modelTurnUsed: llmTurnUsed,
					reason: `pipeline_max_transitions_exceeded:${spec.maxNodeTransitions}`,
				};
			}

			const node = findNode(spec, state.currentNodeId);
			if (node === undefined) {
				state = { ...state, status: "failed" };
				return {
					checkpoint: withPipelineCheckpoint(
						context.goal.checkpoint,
						spec,
						state,
						`missing_node:${state.currentNodeId}`,
					),
					kind: "fail",
					modelTurnUsed: llmTurnUsed,
					reason: `pipeline_node_not_found:${state.currentNodeId}`,
				};
			}

			const prevStep = state.steps[node.id];
			const nowIso = new Date(this.now()).toISOString();
			const scope = buildScope(spec, state);

			if (node.type === "transform") {
				const nextVars = { ...state.vars };
				for (const op of node.operations) {
					if (op.kind === "set") {
						nextVars[op.target] = renderPipelineTemplate(op.value, {
							...scope,
							vars: nextVars,
						});
					} else if (op.kind === "pick") {
						nextVars[op.target] = getPipelinePath({ ...scope, vars: nextVars }, op.from);
					} else {
						const raw = getPipelinePath({ ...scope, vars: nextVars }, op.from);
						nextVars[op.target] =
							typeof raw === "string"
								? mapPipelinePathPrefix(raw, spec.pathMappings, {
										direction: op.direction,
										mappingName: op.mappingName,
									})
								: raw;
					}
				}
				state = {
					...state,
					steps: {
						...state.steps,
						[node.id]: {
							attempts: (prevStep?.attempts ?? 0) + 1,
							finishedAt: nowIso,
							startedAt: prevStep?.startedAt ?? nowIso,
							status: "completed",
						},
					},
					vars: nextVars,
				};
				transitionTo(node.next ?? null);
				context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
				continue;
			}

			if (node.type === "branch") {
				const matched = evaluatePipelineCondition(node.condition, scope);
				const target = matched ? node.onTrue : (node.onFalse ?? null);
				state = {
					...state,
					steps: {
						...state.steps,
						[node.id]: {
							attempts: (prevStep?.attempts ?? 0) + 1,
							finishedAt: nowIso,
							output: { matched, target },
							startedAt: prevStep?.startedAt ?? nowIso,
							status: "completed",
						},
					},
				};
				transitionTo(target);
				context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
				continue;
			}

			if (node.type === "approval") {
				const promptText = String(renderPipelineTemplate(node.prompt, scope) ?? node.prompt);
				if (context.pendingMessages.length === 0) {
					state = {
						...state,
						status: "waiting_approval",
						steps: {
							...state.steps,
							[node.id]: {
								attempts: (prevStep?.attempts ?? 0) + 1,
								startedAt: prevStep?.startedAt ?? nowIso,
								status: "waiting",
							},
						},
					};
					return {
						checkpoint: withPipelineCheckpoint(
							context.goal.checkpoint,
							spec,
							state,
							`waiting_approval:${node.id}`,
						),
						kind: "needs_attention",
						modelTurnUsed: llmTurnUsed,
						reason: promptText.slice(0, 512),
					};
				}

				const latestMsg = context.pendingMessages[context.pendingMessages.length - 1]!;
				const parsed = parseApprovalDecision(latestMsg);
				if (parsed.decision === "unclear") {
					state = {
						...state,
						lastDecision: "unclear",
						status: "waiting_approval",
						vars: { ...state.vars, approvalFeedback: parsed.feedback },
					};
					return {
						checkpoint: withPipelineCheckpoint(
							context.goal.checkpoint,
							spec,
							state,
							`waiting_approval_unclear:${node.id}`,
						),
						kind: "needs_attention",
						modelTurnUsed: llmTurnUsed,
						reason: `Please reply approve/reject: ${promptText}`.slice(0, 512),
					};
				}

				const approved = parsed.decision === "approved";
				const target = approved ? (node.next ?? null) : (node.onReject ?? null);
				state = {
					...state,
					lastDecision: parsed.decision,
					steps: {
						...state.steps,
						[node.id]: {
							attempts: (prevStep?.attempts ?? 0) + 1,
							finishedAt: nowIso,
							output: { decision: parsed.decision, feedback: parsed.feedback },
							startedAt: prevStep?.startedAt ?? nowIso,
							status: approved ? "completed" : "rejected",
						},
					},
					vars: { ...state.vars, approvalFeedback: parsed.feedback },
				};
				if (!approved && target === null) {
					state = { ...state, status: "failed" };
					return {
						checkpoint: withPipelineCheckpoint(
							context.goal.checkpoint,
							spec,
							state,
							`rejected:${node.id}`,
						),
						kind: "fail",
						modelTurnUsed: llmTurnUsed,
						reason: `approval_rejected:${node.id}:${parsed.feedback}`.slice(0, 512),
					};
				}
				transitionTo(target);
				context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
				continue;
			}

			if (node.type === "tool") {
				const renderedArgs = renderPipelineTemplate(node.args, scope) as Record<string, unknown>;
				const attempt = (prevStep?.attempts ?? 0) + 1;
				const startedMs = this.now();
				const result = await this.toolPort.invokeTool({
					args: renderedArgs,
					conversationId: context.goal.durableConversationId,
					goal: context.goal,
					signal: context.signal,
					toolName: node.tool,
				});
				const durationMs = Math.max(0, this.now() - startedMs);
				context.traceStep?.({
					durationMs,
					...(result.ok ? {} : { errorCode: result.error ?? "tool_failed" }),
					kind: "tool",
					ok: result.ok,
					source: "planner",
					summary: `pipeline:${node.id} ${node.tool} ${result.ok ? "completed" : "failed"}`,
					toolName: node.tool,
				});

				if (result.ok) {
					const bounded = boundPipelineOutput(result.output);
					state = {
						...state,
						steps: {
							...state.steps,
							[node.id]: {
								attempts: attempt,
								finishedAt: new Date(this.now()).toISOString(),
								output: bounded,
								startedAt: prevStep?.startedAt ?? nowIso,
								status: "completed",
							},
						},
						vars: applyAssignments(state.vars, node.assign, result.output),
					};
					transitionTo(node.next ?? null);
					context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
					continue;
				}

				const errorMsg = result.error ?? "tool_failed";
				const maxAttempts = node.retry?.maxAttempts ?? 1;
				if (attempt < maxAttempts && node.retry !== undefined) {
					const delayMs = retryDelayMs(node.retry, attempt);
					state = {
						...state,
						status: "waiting_poll",
						steps: {
							...state.steps,
							[node.id]: {
								attempts: attempt,
								error: errorMsg,
								startedAt: prevStep?.startedAt ?? nowIso,
								status: "waiting",
							},
						},
					};
					return {
						actionsDelta: 1,
						checkpoint: withPipelineCheckpoint(
							context.goal.checkpoint,
							spec,
							state,
							`retry:${node.id}:${attempt}/${maxAttempts}`,
						),
						kind: "wait",
						modelTurnUsed: llmTurnUsed,
						nextRunAfterMs: delayMs,
						reason: `Retrying ${node.id} (${attempt}/${maxAttempts}): ${errorMsg}`.slice(0, 512),
						stage: node.id,
					};
				}

				const routed = failOrRoute(node, node.onError, errorMsg, {
					attempts: attempt,
					error: errorMsg,
					finishedAt: new Date(this.now()).toISOString(),
					startedAt: prevStep?.startedAt ?? nowIso,
					status: "failed",
				});
				if (routed === "continue") continue;
				return routed;
			}

			if (node.type === "poll") {
				const renderedArgs = renderPipelineTemplate(node.args, scope) as Record<string, unknown>;
				const pollStartedAtMs = prevStep?.pollStartedAtMs ?? this.now();
				const pollAttempts = (prevStep?.pollAttempts ?? 0) + 1;
				const startedMs = this.now();
				const result = await this.toolPort.invokeTool({
					args: renderedArgs,
					conversationId: context.goal.durableConversationId,
					goal: context.goal,
					signal: context.signal,
					toolName: node.tool,
				});
				context.traceStep?.({
					durationMs: Math.max(0, this.now() - startedMs),
					...(result.ok ? {} : { errorCode: result.error ?? "poll_failed" }),
					kind: "tool",
					ok: result.ok,
					source: "planner",
					summary: `pipeline:${node.id} poll ${pollAttempts}/${node.maxAttempts}`,
					toolName: node.tool,
				});

				if (result.ok && evaluatePipelineCondition(node.until, result.output)) {
					state = {
						...state,
						steps: {
							...state.steps,
							[node.id]: {
								attempts: (prevStep?.attempts ?? 0) + 1,
								finishedAt: new Date(this.now()).toISOString(),
								output: boundPipelineOutput(result.output),
								pollAttempts,
								pollStartedAtMs,
								startedAt: prevStep?.startedAt ?? nowIso,
								status: "completed",
							},
						},
						vars: applyAssignments(state.vars, node.assign, result.output),
					};
					transitionTo(node.next ?? null);
					context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
					continue;
				}

				const failedCond =
					result.ok &&
					node.failWhen !== undefined &&
					evaluatePipelineCondition(node.failWhen, result.output);
				const timedOut =
					node.timeoutMs !== undefined && this.now() - pollStartedAtMs >= node.timeoutMs;
				if (failedCond || timedOut || pollAttempts >= node.maxAttempts) {
					const reason = failedCond
						? "poll_fail_condition_matched"
						: timedOut
							? `poll_timeout:${node.timeoutMs}ms`
							: `poll_max_attempts:${node.maxAttempts}`;
					const routed = failOrRoute(node, node.onError, reason, {
						attempts: (prevStep?.attempts ?? 0) + 1,
						error: reason,
						finishedAt: new Date(this.now()).toISOString(),
						output: result.ok ? boundPipelineOutput(result.output) : undefined,
						pollAttempts,
						pollStartedAtMs,
						startedAt: prevStep?.startedAt ?? nowIso,
						status: "failed",
					});
					if (routed === "continue") continue;
					return routed;
				}

				const nextDelayMs = Math.min(
					node.maxIntervalMs,
					Math.round(node.intervalMs * node.backoffFactor ** Math.max(0, pollAttempts - 1)),
				);
				state = {
					...state,
					status: "waiting_poll",
					steps: {
						...state.steps,
						[node.id]: {
							attempts: (prevStep?.attempts ?? 0) + 1,
							...(result.ok
								? { output: boundPipelineOutput(result.output) }
								: { error: result.error ?? "poll_error" }),
							pollAttempts,
							pollStartedAtMs,
							startedAt: prevStep?.startedAt ?? nowIso,
							status: "waiting",
						},
					},
				};
				return {
					actionsDelta: 1,
					checkpoint: withPipelineCheckpoint(
						context.goal.checkpoint,
						spec,
						state,
						`poll:${node.id}:${pollAttempts}/${node.maxAttempts}`,
					),
					kind: "wait",
					modelTurnUsed: llmTurnUsed,
					nextRunAfterMs: nextDelayMs,
					reason: `Polling ${node.id} (${pollAttempts}/${node.maxAttempts})`,
					stage: node.id,
				};
			}

			// node.type === "llm": the only node kind that invokes the model.
			const renderedPrompt = String(renderPipelineTemplate(node.prompt, scope) ?? node.prompt);
			const attempt = (prevStep?.attempts ?? 0) + 1;
			llmTurnUsed = true;
			try {
				const reply = await context.runModelTurn(renderedPrompt);
				const output = node.expectJson ? extractPipelineJsonReply(reply.text) : reply.text.trim();
				state = {
					...state,
					steps: {
						...state.steps,
						[node.id]: {
							attempts: attempt,
							finishedAt: new Date(this.now()).toISOString(),
							output: boundPipelineOutput(output),
							startedAt: prevStep?.startedAt ?? nowIso,
							status: "completed",
						},
					},
					vars: applyAssignments(state.vars, node.assign, output),
				};
				transitionTo(node.next ?? null);
				context.persistCheckpoint?.(withPipelineCheckpoint(context.goal.checkpoint, spec, state));
				continue;
			} catch (error) {
				const errorMsg = formatError(error);
				const maxAttempts = node.retry?.maxAttempts ?? 1;
				if (attempt < maxAttempts && node.retry !== undefined) {
					const delayMs = retryDelayMs(node.retry, attempt);
					state = {
						...state,
						status: "waiting_poll",
						steps: {
							...state.steps,
							[node.id]: {
								attempts: attempt,
								error: errorMsg,
								startedAt: prevStep?.startedAt ?? nowIso,
								status: "waiting",
							},
						},
					};
					return {
						checkpoint: withPipelineCheckpoint(
							context.goal.checkpoint,
							spec,
							state,
							`retry_llm:${node.id}:${attempt}/${maxAttempts}`,
						),
						kind: "wait",
						modelTurnUsed: true,
						nextRunAfterMs: delayMs,
						reason: `Retrying llm node ${node.id} (${attempt}/${maxAttempts}): ${errorMsg}`.slice(
							0,
							512,
						),
						stage: node.id,
					};
				}
				const routed = failOrRoute(node, node.onError, errorMsg, {
					attempts: attempt,
					error: errorMsg,
					finishedAt: new Date(this.now()).toISOString(),
					startedAt: prevStep?.startedAt ?? nowIso,
					status: "failed",
				});
				if (routed === "continue") continue;
				return routed;
			}
		}
	}
}
