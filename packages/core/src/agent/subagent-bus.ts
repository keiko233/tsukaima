import { randomUUID } from "node:crypto";
import { AgentBase, type AgentModelStepFn, type AgentRunHandle } from "./agent-base.ts";
import {
	AuthChainViolationError,
	currentAgentId,
	deriveChildAuthChain,
	isAncestorInLineage,
	isMixedSteerPrincipal,
} from "./auth-chain.ts";
import type { ToolPolicyGate } from "./tool-policy-gate.ts";
import type {
	AgentBudget,
	AgentCapability,
	AgentMessage,
	AgentProfile,
	AgentRunResult,
	AgentRunStatus,
	AgentToolDefinition,
	AuthChain,
	SubagentContextMode,
	SubagentNotificationMode,
} from "./types.ts";

export interface SubagentRunSnapshot {
	readonly runId: string;
	readonly agentId: string;
	readonly parentAgentId: string;
	readonly rootConversationId: string;
	readonly profileId: string;
	readonly title?: string | undefined;
	readonly depth: number;
	readonly status: AgentRunStatus;
	readonly startedAtMs: number;
	readonly completedAtMs?: number | undefined;
	readonly steps: number;
	readonly toolCalls: number;
	readonly tokensUsed: number;
	readonly output?: string | undefined;
	readonly error?: string | undefined;
}

export interface SubagentSpawnInput {
	readonly parentChain: AuthChain;
	readonly parentProfile: AgentProfile;
	readonly parentSignal?: AbortSignal | undefined;
	readonly parentMessages?: readonly AgentMessage[] | undefined;
	readonly profileId: string;
	readonly task: string;
	readonly title?: string | undefined;
	readonly contextMode?: SubagentContextMode | undefined;
	readonly retainAdmin?: boolean | undefined;
	readonly requestedCapabilities?: readonly AgentCapability[] | undefined;
	readonly budgetOverride?:
		| {
				readonly maxSteps?: number | undefined;
				readonly maxDurationMs?: number | undefined;
				readonly maxTokens?: number | undefined;
		  }
		| undefined;
}

export interface SubagentParentNotification {
	readonly runId: string;
	readonly parentAgentId: string;
	readonly rootConversationId: string;
	readonly profileId: string;
	readonly result: AgentRunResult;
}

export interface SubagentBusOptions {
	readonly profiles: ReadonlyMap<string, AgentProfile>;
	readonly toolsForProfile: (profile: AgentProfile) => ReadonlyMap<string, AgentToolDefinition>;
	readonly modelStepForProfile: (profile: AgentProfile) => AgentModelStepFn;
	readonly gate: ToolPolicyGate;
	readonly onParentNotification?:
		| ((event: SubagentParentNotification) => Promise<void> | void)
		| undefined;
	readonly maxTerminalRetention?: number | undefined;
	readonly terminalTtlMs?: number | undefined;
	readonly now?: (() => number) | undefined;
}

interface RootBudgetLedger {
	remainingSteps: number;
	remainingTokens: number | undefined;
}

interface ActiveSubagentEntry {
	readonly runId: string;
	readonly agentId: string;
	readonly parentAgentId: string;
	readonly rootConversationId: string;
	readonly profile: AgentProfile;
	readonly title?: string | undefined;
	readonly depth: number;
	readonly startedAtMs: number;
	readonly notificationMode: SubagentNotificationMode;
	readonly handle: AgentRunHandle;
	readonly reservedSteps: number;
	readonly reservedTokens: number | undefined;
}

const DEFAULT_MAX_TERMINAL_RETENTION = 200;
const DEFAULT_TERMINAL_TTL_MS = 15 * 60 * 1_000;

/**
 * First-class subagent orchestrator with monotonic AuthChain derivation, depth/concurrency/cycle
 * guards, shared per-root BudgetLedger, lineage-restricted steer/stop with recursive taint
 * propagation, bounded terminal-run GC, and graceful shutdown.
 */
export class SubagentBus {
	private readonly agentBase = new AgentBase();
	private readonly options: SubagentBusOptions;
	private readonly now: () => number;
	private readonly maxTerminalRetention: number;
	private readonly terminalTtlMs: number;
	private readonly activeRuns = new Map<string, ActiveSubagentEntry>();
	private readonly terminalRuns = new Map<string, SubagentRunSnapshot>();
	private readonly childrenByParent = new Map<string, Set<string>>();
	private readonly rootLedgers = new Map<string, RootBudgetLedger>();
	private readonly disposedRoots = new Set<string>();

	constructor(options: SubagentBusOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		this.maxTerminalRetention = options.maxTerminalRetention ?? DEFAULT_MAX_TERMINAL_RETENTION;
		this.terminalTtlMs = options.terminalTtlMs ?? DEFAULT_TERMINAL_TTL_MS;
	}

	markRootDisposed(rootConversationId: string): void {
		this.disposedRoots.add(rootConversationId);
	}

	spawn(input: SubagentSpawnInput): SubagentRunSnapshot {
		const { parentChain, parentProfile, profileId, task } = input;
		if (!parentChain.effectiveCapabilities.has("subagent.spawn")) {
			throw new AuthChainViolationError(
				"missing_capability",
				"Parent AuthChain lacks subagent.spawn capability",
			);
		}
		if (parentChain.tainted) {
			throw new AuthChainViolationError(
				"tainted_parent",
				"Tainted AuthChain cannot spawn subagents",
			);
		}

		const currentDepth = Math.max(0, parentChain.lineage.length - 1);
		if (currentDepth >= parentProfile.subagentPolicy.maxDepth) {
			throw new AuthChainViolationError(
				"max_depth_exceeded",
				`Subagent depth limit (${parentProfile.subagentPolicy.maxDepth}) reached`,
			);
		}
		if (!parentProfile.subagentPolicy.allowedProfiles.includes(profileId)) {
			throw new AuthChainViolationError(
				"profile_not_allowed",
				`Profile "${parentProfile.id}" is not allowed to spawn "${profileId}"`,
			);
		}

		const childProfile = this.options.profiles.get(profileId);
		if (childProfile === undefined) {
			throw new AuthChainViolationError(
				"unknown_profile",
				`Unknown subagent profile "${profileId}"`,
			);
		}

		// Cycle guard
		if (
			parentProfile.subagentPolicy.allowReentry !== true &&
			parentChain.lineage.some((entry) => entry.profileId === profileId)
		) {
			throw new AuthChainViolationError(
				"profile_cycle_detected",
				`Recursive spawn of profile "${profileId}" is blocked by cycle guard`,
			);
		}

		const parentAgentId = currentAgentId(parentChain);
		const siblingSet = this.childrenByParent.get(parentAgentId) ?? new Set<string>();
		if (siblingSet.size >= parentProfile.subagentPolicy.maxConcurrentChildren) {
			throw new AuthChainViolationError(
				"max_concurrent_children",
				`Parent "${parentAgentId}" reached maxConcurrentChildren (${parentProfile.subagentPolicy.maxConcurrentChildren})`,
			);
		}

		const childAgentId = `sub_${randomUUID().slice(0, 12)}`;
		const runId = `run_${randomUUID().slice(0, 12)}`;
		const startedAtMs = this.now();

		const childChain = deriveChildAuthChain(parentChain, {
			agentId: childAgentId,
			profileId: childProfile.id,
			surface: childProfile.surface,
			requestedCapabilities: input.requestedCapabilities ?? childProfile.declaredCapabilities,
			retainAdmin: input.retainAdmin === true,
			nowMs: startedAtMs,
		});

		// Shared per-root BudgetLedger reservation
		const ledger = this.getOrCreateLedger(parentChain.rootConversationId, parentProfile.budget);
		const desiredSteps = Math.min(
			childProfile.budget.maxSteps,
			input.budgetOverride?.maxSteps ?? childProfile.budget.maxSteps,
			parentProfile.budget.maxSteps,
		);
		if (ledger.remainingSteps < desiredSteps || desiredSteps <= 0) {
			throw new AuthChainViolationError(
				"budget_exhausted",
				`Insufficient root step budget to spawn "${profileId}" (remaining=${ledger.remainingSteps}, requested=${desiredSteps})`,
			);
		}
		const desiredTokens =
			childProfile.budget.maxTokens !== undefined || input.budgetOverride?.maxTokens !== undefined
				? Math.min(
						childProfile.budget.maxTokens ?? Number.MAX_SAFE_INTEGER,
						input.budgetOverride?.maxTokens ?? Number.MAX_SAFE_INTEGER,
						ledger.remainingTokens ?? Number.MAX_SAFE_INTEGER,
					)
				: undefined;
		if (
			ledger.remainingTokens !== undefined &&
			desiredTokens !== undefined &&
			ledger.remainingTokens < desiredTokens
		) {
			throw new AuthChainViolationError(
				"budget_exhausted",
				`Insufficient root token budget to spawn "${profileId}"`,
			);
		}
		ledger.remainingSteps -= desiredSteps;
		if (ledger.remainingTokens !== undefined && desiredTokens !== undefined) {
			ledger.remainingTokens -= desiredTokens;
		}

		const effectiveBudget: AgentBudget = {
			maxSteps: desiredSteps,
			maxDurationMs: Math.min(
				childProfile.budget.maxDurationMs,
				input.budgetOverride?.maxDurationMs ?? childProfile.budget.maxDurationMs,
				parentProfile.budget.maxDurationMs,
			),
			stepTimeoutMs: Math.min(
				childProfile.budget.stepTimeoutMs,
				parentProfile.budget.stepTimeoutMs,
			),
			...(childProfile.budget.heartbeatIntervalMs !== undefined
				? { heartbeatIntervalMs: childProfile.budget.heartbeatIntervalMs }
				: {}),
			...(desiredTokens !== undefined ? { maxTokens: desiredTokens } : {}),
		};

		const effectiveProfile: AgentProfile = {
			...childProfile,
			budget: effectiveBudget,
		};

		const contextMode = input.contextMode ?? parentProfile.subagentPolicy.defaultContextMode;
		const initialMessages = this.seedMessages(contextMode, parentChain, input.parentMessages, task);

		const handle = this.agentBase.start({
			profile: effectiveProfile,
			chain: childChain,
			initialMessages,
			tools: this.options.toolsForProfile(effectiveProfile),
			modelStep: this.options.modelStepForProfile(effectiveProfile),
			gate: this.options.gate,
			parentSignal: input.parentSignal,
			now: this.now,
		});

		const entry: ActiveSubagentEntry = {
			runId,
			agentId: childAgentId,
			parentAgentId,
			rootConversationId: parentChain.rootConversationId,
			profile: effectiveProfile,
			...(input.title !== undefined ? { title: input.title } : {}),
			depth: childChain.lineage.length - 1,
			startedAtMs,
			notificationMode: parentProfile.subagentPolicy.notificationMode,
			handle,
			reservedSteps: desiredSteps,
			reservedTokens: desiredTokens,
		};

		this.activeRuns.set(runId, entry);
		siblingSet.add(runId);
		this.childrenByParent.set(parentAgentId, siblingSet);

		void handle.promise.then((result) => {
			this.settleRun(entry, result);
		});

		return this.toActiveSnapshot(entry);
	}

	status(
		callerChain: AuthChain,
		options: {
			readonly runId?: string | undefined;
			readonly includeCompleted?: boolean | undefined;
		} = {},
	): readonly SubagentRunSnapshot[] {
		this.pruneExpiredTerminalRuns();
		const callerId = currentAgentId(callerChain);
		const results: SubagentRunSnapshot[] = [];

		if (options.runId !== undefined) {
			const active = this.activeRuns.get(options.runId);
			if (active !== undefined && this.canInspect(callerChain, callerId, active)) {
				return [this.toActiveSnapshot(active)];
			}
			const terminal = this.terminalRuns.get(options.runId);
			if (
				terminal !== undefined &&
				terminal.rootConversationId === callerChain.rootConversationId
			) {
				return [terminal];
			}
			return [];
		}

		for (const active of this.activeRuns.values()) {
			if (this.canInspect(callerChain, callerId, active)) {
				results.push(this.toActiveSnapshot(active));
			}
		}
		if (options.includeCompleted === true) {
			for (const terminal of this.terminalRuns.values()) {
				if (
					terminal.rootConversationId === callerChain.rootConversationId &&
					(terminal.parentAgentId === callerId || callerChain.lineage.length === 1)
				) {
					results.push(terminal);
				}
			}
		}
		return results;
	}

	steer(
		callerChain: AuthChain,
		runId: string,
		message: string,
		mode: "steer" | "follow_up" = "steer",
	): boolean {
		const target = this.activeRuns.get(runId);
		if (target === undefined) return false;
		this.assertLineageControl(callerChain, target);

		const targetChain = target.handle.getCurrentChain();
		const mixedPrincipal = isMixedSteerPrincipal(targetChain.principal, callerChain.principal);
		if (targetChain.principal.isAdmin && (callerChain.tainted || mixedPrincipal)) {
			throw new AuthChainViolationError(
				"principal_mismatch_denied",
				`Cannot steer admin run "${runId}" from a different or tainted principal`,
			);
		}
		if (callerChain.tainted || mixedPrincipal) {
			this.propagateTaintRecursive(target, "ancestor_tainted_steer");
		}
		target.handle.enqueueSteer({
			message,
			mode,
			senderPrincipal: callerChain.principal,
			receivedAtMs: this.now(),
		});
		return true;
	}

	stop(callerChain: AuthChain, runId: string, reason = "stopped_by_parent"): boolean {
		const target = this.activeRuns.get(runId);
		if (target === undefined) return false;
		this.assertLineageControl(callerChain, target);
		this.abortRecursive(target, reason);
		return true;
	}

	async awaitRun(runId: string): Promise<AgentRunResult | undefined> {
		const active = this.activeRuns.get(runId);
		if (active !== undefined) {
			return active.handle.promise;
		}
		const terminal = this.terminalRuns.get(runId);
		if (terminal === undefined) return undefined;
		return {
			agentId: terminal.agentId,
			profileId: terminal.profileId,
			status: terminal.status,
			output: terminal.output ?? "",
			steps: terminal.steps,
			toolCalls: terminal.toolCalls,
			tokensUsed: terminal.tokensUsed,
			durationMs: (terminal.completedAtMs ?? terminal.startedAtMs) - terminal.startedAtMs,
			tainted: false,
			...(terminal.error !== undefined ? { error: terminal.error } : {}),
		};
	}

	async shutdown(reason = "server_shutdown"): Promise<void> {
		const activePromises: Promise<AgentRunResult>[] = [];
		for (const entry of this.activeRuns.values()) {
			entry.handle.controller.abort(reason);
			activePromises.push(entry.handle.promise);
		}
		await Promise.allSettled(activePromises);
	}

	private assertLineageControl(callerChain: AuthChain, target: ActiveSubagentEntry): void {
		const callerId = currentAgentId(callerChain);
		const targetChain = target.handle.getCurrentChain();
		const isAncestor = isAncestorInLineage(callerId, targetChain);
		const isRootAdmin =
			callerChain.lineage.length === 1 &&
			callerChain.rootConversationId === target.rootConversationId &&
			callerChain.principal.isAdmin &&
			!callerChain.tainted;
		if (!isAncestor && !isRootAdmin) {
			throw new AuthChainViolationError(
				"lineage_control_denied",
				`Agent "${callerId}" is not an ancestor of subagent "${target.runId}"`,
			);
		}
	}

	private propagateTaintRecursive(entry: ActiveSubagentEntry, reason: string): void {
		entry.handle.forceTaint(reason);
		const childRunIds = this.childrenByParent.get(entry.agentId);
		if (childRunIds === undefined) return;
		for (const childRunId of childRunIds) {
			const child = this.activeRuns.get(childRunId);
			if (child !== undefined) {
				this.propagateTaintRecursive(child, reason);
			}
		}
	}

	private abortRecursive(entry: ActiveSubagentEntry, reason: string): void {
		entry.handle.controller.abort(reason);
		const childRunIds = this.childrenByParent.get(entry.agentId);
		if (childRunIds === undefined) return;
		for (const childRunId of childRunIds) {
			const child = this.activeRuns.get(childRunId);
			if (child !== undefined) {
				this.abortRecursive(child, reason);
			}
		}
	}

	private canInspect(
		callerChain: AuthChain,
		callerId: string,
		entry: ActiveSubagentEntry,
	): boolean {
		if (entry.rootConversationId !== callerChain.rootConversationId) return false;
		if (entry.parentAgentId === callerId) return true;
		return isAncestorInLineage(callerId, entry.handle.getCurrentChain());
	}

	private settleRun(entry: ActiveSubagentEntry, result: AgentRunResult): void {
		this.activeRuns.delete(entry.runId);
		const siblings = this.childrenByParent.get(entry.parentAgentId);
		if (siblings !== undefined) {
			siblings.delete(entry.runId);
			if (siblings.size === 0) {
				this.childrenByParent.delete(entry.parentAgentId);
			}
		}

		// Refund unused budget to root ledger
		const ledger = this.rootLedgers.get(entry.rootConversationId);
		if (ledger !== undefined) {
			ledger.remainingSteps += Math.max(0, entry.reservedSteps - result.steps);
			if (ledger.remainingTokens !== undefined && entry.reservedTokens !== undefined) {
				ledger.remainingTokens += Math.max(0, entry.reservedTokens - result.tokensUsed);
			}
		}

		const snapshot: SubagentRunSnapshot = {
			runId: entry.runId,
			agentId: entry.agentId,
			parentAgentId: entry.parentAgentId,
			rootConversationId: entry.rootConversationId,
			profileId: entry.profile.id,
			...(entry.title !== undefined ? { title: entry.title } : {}),
			depth: entry.depth,
			status: result.status,
			startedAtMs: entry.startedAtMs,
			completedAtMs: this.now(),
			steps: result.steps,
			toolCalls: result.toolCalls,
			tokensUsed: result.tokensUsed,
			output: result.output,
			...(result.error !== undefined ? { error: result.error } : {}),
		};
		this.terminalRuns.set(entry.runId, snapshot);
		this.pruneExpiredTerminalRuns();

		if (
			entry.notificationMode === "interactive" &&
			this.options.onParentNotification !== undefined &&
			!this.disposedRoots.has(entry.rootConversationId)
		) {
			void Promise.resolve(
				this.options.onParentNotification({
					runId: entry.runId,
					parentAgentId: entry.parentAgentId,
					rootConversationId: entry.rootConversationId,
					profileId: entry.profile.id,
					result,
				}),
			).catch(() => undefined);
		}
	}

	private pruneExpiredTerminalRuns(): void {
		const cutoff = this.now() - this.terminalTtlMs;
		for (const [id, snap] of this.terminalRuns) {
			if ((snap.completedAtMs ?? snap.startedAtMs) < cutoff) {
				this.terminalRuns.delete(id);
			}
		}
		while (this.terminalRuns.size > this.maxTerminalRetention) {
			const oldestKey = this.terminalRuns.keys().next().value;
			if (oldestKey === undefined) break;
			this.terminalRuns.delete(oldestKey);
		}
	}

	private getOrCreateLedger(
		rootConversationId: string,
		parentBudget: AgentBudget,
	): RootBudgetLedger {
		let ledger = this.rootLedgers.get(rootConversationId);
		if (ledger === undefined) {
			ledger = {
				remainingSteps: parentBudget.maxSteps,
				remainingTokens: parentBudget.maxTokens,
			};
			this.rootLedgers.set(rootConversationId, ledger);
		}
		return ledger;
	}

	private seedMessages(
		mode: SubagentContextMode,
		parentChain: AuthChain,
		parentMessages: readonly AgentMessage[] | undefined,
		task: string,
	): AgentMessage[] {
		if (mode === "fork" && parentMessages !== undefined) {
			return [...parentMessages.slice(-20), { role: "user", content: task }];
		}
		if (mode === "lineage-only") {
			const lineageSummary = parentChain.lineage
				.map((e) => `${e.profileId}(${e.surface},d=${e.depth})`)
				.join(" -> ");
			return [
				{ role: "system", content: `Lineage: ${lineageSummary}` },
				{ role: "user", content: task },
			];
		}
		return [{ role: "user", content: task }];
	}

	private toActiveSnapshot(entry: ActiveSubagentEntry): SubagentRunSnapshot {
		return {
			runId: entry.runId,
			agentId: entry.agentId,
			parentAgentId: entry.parentAgentId,
			rootConversationId: entry.rootConversationId,
			profileId: entry.profile.id,
			...(entry.title !== undefined ? { title: entry.title } : {}),
			depth: entry.depth,
			status: "running",
			startedAtMs: entry.startedAtMs,
			steps: entry.handle.getSteps(),
			toolCalls: entry.handle.getToolCalls(),
			tokensUsed: 0,
		};
	}
}
