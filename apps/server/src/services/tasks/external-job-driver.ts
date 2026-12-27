import type { AgentTaskSideEffect, AgentTaskWakeupPolicy } from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";
import type { Logger } from "../../logging.ts";
import type { AgentTaskRow } from "./agent-task-store.ts";
import type {
	AgentTaskManager,
	ManagedTaskOutcome,
	ManagedTaskResult,
	TaskReconcileHandler,
} from "./agent-task-manager.ts";
import {
	isShutdownReconcileAbort,
	SERVER_SHUTDOWN_RECONCILE_REASON,
} from "./task-manager-types.ts";

export type ExternalJobPollVerdict =
	| {
			readonly status: "running";
			readonly current?: number | undefined;
			readonly total?: number | undefined;
			readonly message?: string | undefined;
			readonly nextPollMs?: number | undefined;
	  }
	| {
			readonly status: "completed";
			readonly result: ManagedTaskResult;
	  }
	| {
			readonly status: "failed" | "cancelled";
			readonly code?: string | undefined;
			readonly message?: string | undefined;
			readonly retryable?: boolean | undefined;
	  };

export interface ExternalJobPollSpec {
	readonly kind: string;
	readonly poll: (
		externalTaskId: string,
		meta: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<ExternalJobPollVerdict>;
	readonly cancel?:
		| ((externalTaskId: string, meta: Record<string, unknown>) => Promise<void>)
		| undefined;
}

export interface SubmitExternalJobInput {
	readonly args: Record<string, unknown>;
	readonly authChain: AuthChain;
	readonly canonicalName: string;
	readonly externalJobId: string;
	readonly initialPollDelayMs: number;
	readonly jobKind: string;
	readonly jobMeta: Record<string, unknown>;
	readonly maxDurationMs: number;
	readonly originRunId?: string | undefined;
	readonly originToolCallId?: string | undefined;
	readonly ownerDurableConversationId: string;
	readonly sideEffect?: AgentTaskSideEffect | undefined;
	readonly toolName: string;
	readonly wakeupPolicy?: AgentTaskWakeupPolicy | undefined;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		const onAbort = (): void => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Lock-free submit-and-poll external job driver backed by `AgentTaskManager`.
 * Never holds `ConversationExecutionLock` while polling and registers an `async_job` reconciler
 * so external jobs (e.g., video generation) survive server restarts cleanly.
 */
export class ExternalJobPollDriver {
	readonly #logger: Logger;
	readonly #manager: AgentTaskManager;
	readonly #specs = new Map<string, ExternalJobPollSpec>();

	constructor(options: { readonly logger: Logger; readonly manager: AgentTaskManager }) {
		this.#logger = options.logger.child("tsukaima::server::external-jobs");
		this.#manager = options.manager;
		this.#manager.registerReconciler("async_job", this.createReconciler());
	}

	registerJobKind(spec: ExternalJobPollSpec): () => void {
		this.#specs.set(spec.kind, spec);
		return () => {
			if (this.#specs.get(spec.kind) === spec) this.#specs.delete(spec.kind);
		};
	}

	async submitAndTrack(input: SubmitExternalJobInput): Promise<ManagedTaskOutcome> {
		const spec = this.#specs.get(input.jobKind);
		if (spec === undefined) {
			throw new Error(`No external job spec registered for kind "${input.jobKind}"`);
		}
		const basePollMs = Math.max(50, Math.floor(input.initialPollDelayMs));
		return await this.#manager.executeManaged({
			args: input.args,
			authChain: input.authChain,
			blockingMode: "always_async",
			canonicalName: input.canonicalName,
			driver: "async_job",
			execute: async (signal, reporter) => {
				await reporter.bindExternalTask({
					driver: "async_job",
					externalTaskId: input.externalJobId,
				});
				let delayMs = basePollMs;
				while (!signal.aborted) {
					await sleepAbortable(delayMs, signal);
					if (signal.aborted) break;
					let verdict: ExternalJobPollVerdict;
					try {
						verdict = await spec.poll(input.externalJobId, input.jobMeta, signal);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						this.#logger.debug("external job poll transient error; retrying", {
							error: message,
							externalJobId: input.externalJobId,
							jobKind: input.jobKind,
						});
						delayMs = Math.min(30_000, Math.round(delayMs * 1.5));
						continue;
					}
					if (verdict.status === "running") {
						reporter.reportProgress({
							...(verdict.current === undefined ? {} : { current: verdict.current }),
							...(verdict.message === undefined ? {} : { message: verdict.message }),
							...(verdict.total === undefined ? {} : { total: verdict.total }),
						});
						delayMs = Math.max(50, verdict.nextPollMs ?? basePollMs);
						continue;
					}
					if (verdict.status === "completed") {
						return verdict.result;
					}
					throw new Error(verdict.message ?? `External job ${verdict.status}`);
				}
				if (isShutdownReconcileAbort(signal)) {
					throw new Error(SERVER_SHUTDOWN_RECONCILE_REASON);
				}
				await spec.cancel?.(input.externalJobId, input.jobMeta).catch(() => undefined);
				throw new Error("cancelled");
			},
			maxDurationMs: input.maxDurationMs,
			originRunId: input.originRunId,
			originToolCallId: input.originToolCallId,
			ownerDurableConversationId: input.ownerDurableConversationId,
			replayPayload: {
				jobKind: input.jobKind,
				jobMeta: input.jobMeta,
			},
			sideEffect: input.sideEffect ?? "mutating",
			toolName: input.toolName,
			wakeupPolicy: input.wakeupPolicy ?? "auto_wake",
		});
	}

	createReconciler(): TaskReconcileHandler {
		return {
			cancel: async (task: AgentTaskRow) => {
				const parsed = this.#parseJobPayload(task);
				if (parsed === undefined || task.externalTaskId === null) return;
				const spec = this.#specs.get(parsed.jobKind);
				await spec?.cancel?.(task.externalTaskId, parsed.jobMeta);
			},
			reconcile: async (task: AgentTaskRow) => {
				if (task.externalTaskId === null) {
					return {
						code: "missing_external_id",
						message: "Missing externalTaskId",
						status: "uncertain",
					};
				}
				const parsed = this.#parseJobPayload(task);
				if (parsed === undefined) {
					return {
						code: "missing_job_meta",
						message: "Missing external job metadata",
						status: "uncertain",
					};
				}
				const spec = this.#specs.get(parsed.jobKind);
				if (spec === undefined) {
					return {
						code: "job_spec_unavailable",
						message: `External job kind "${parsed.jobKind}" not registered`,
						status: "uncertain",
					};
				}
				const controller = new AbortController();
				const verdict = await spec.poll(task.externalTaskId, parsed.jobMeta, controller.signal);
				if (verdict.status === "completed") {
					return { result: verdict.result, status: "completed" };
				}
				if (verdict.status === "running") {
					return { message: verdict.message, status: "running" };
				}
				return {
					code: verdict.code ?? verdict.status,
					message: verdict.message,
					retryable: verdict.retryable,
					status: verdict.status,
				};
			},
		};
	}

	#parseJobPayload(
		task: AgentTaskRow,
	): { readonly jobKind: string; readonly jobMeta: Record<string, unknown> } | undefined {
		if (task.replayPayloadJson === null) return undefined;
		try {
			const raw = JSON.parse(task.replayPayloadJson) as {
				readonly jobKind?: unknown;
				readonly jobMeta?: unknown;
			};
			if (
				typeof raw.jobKind === "string" &&
				typeof raw.jobMeta === "object" &&
				raw.jobMeta !== null &&
				!Array.isArray(raw.jobMeta)
			) {
				return { jobKind: raw.jobKind, jobMeta: raw.jobMeta as Record<string, unknown> };
			}
		} catch {}
		return undefined;
	}
}
