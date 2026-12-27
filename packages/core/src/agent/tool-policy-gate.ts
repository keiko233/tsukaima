import { randomUUID } from "node:crypto";
import {
	RESERVED_CHAT_ONLY_TOOL_NAMES,
	RESERVED_CODING_TOOL_NAMES,
	RESERVED_EXEC_TOOL_NAMES,
	RESERVED_GOAL_ONLY_TOOL_NAMES,
	RESERVED_REALTIME_ONLY_TOOL_NAMES,
} from "../harness/types.ts";
import type { JsonValue } from "../model-types.ts";
import { ADMIN_ONLY_CAPABILITIES } from "./auth-chain.ts";
import type {
	ToolApprovalHandler,
	ToolGateDecision,
	ToolGateDenyCode,
	ToolGateRequest,
	ToolHookDecision,
	ToolPolicyAuditRecord,
	ToolPolicyAuditSink,
} from "./types.ts";

const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

export interface ToolPolicyGateOptions {
	readonly audit?: ToolPolicyAuditSink | undefined;
	readonly approvalHandler?: ToolApprovalHandler | undefined;
	readonly now?: (() => number) | undefined;
}

function isToolDenied(
	deniedTools: ReadonlySet<string>,
	toolName: string,
	canonicalToolName: string,
	action: string | undefined,
): boolean {
	if (deniedTools.has(toolName) || deniedTools.has(canonicalToolName)) {
		return true;
	}
	if (action !== undefined && action.length > 0) {
		if (
			deniedTools.has(`${toolName}:${action}`) ||
			deniedTools.has(`${canonicalToolName}:${action}`)
		) {
			return true;
		}
	}
	return false;
}

function hasReservedToolName(
	request: ToolGateRequest,
	canonical: string,
	reserved: ReadonlySet<string>,
): boolean {
	return reserved.has(request.toolName) || reserved.has(canonical);
}

async function runHookWithTimeout(
	hookId: string,
	timeoutMs: number,
	fn: () => Promise<ToolHookDecision | void> | ToolHookDecision | void,
): Promise<ToolHookDecision | void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve().then(fn),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`PreToolUse hook "${hookId}" timed out after ${timeoutMs}ms`));
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Deterministic 5-stage tool authorization gate with two-phase audit logging:
 * 1. Chain Expiry & Hard Deny (canonical name, action-qualified patterns, denied capabilities)
 * 2. Inherited PreToolUse Hooks (root-to-leaf, fail-closed on throw or timeout)
 * 3. Surface Isolation & Capability / Admin Verification
 * 4. Approval / Escalation (fail-closed if required and no handler bound)
 * 5. Allow + Structured Phase 1 / Phase 2 Audit Emission
 */
export class ToolPolicyGate {
	private readonly auditSink: ToolPolicyAuditSink | undefined;
	private readonly approvalHandler: ToolApprovalHandler | undefined;
	private readonly now: () => number;

	constructor(options: ToolPolicyGateOptions = {}) {
		this.auditSink = options.audit;
		this.approvalHandler = options.approvalHandler;
		this.now = options.now ?? Date.now;
	}

	async evaluate(request: ToolGateRequest): Promise<ToolGateDecision> {
		const auditId = `aud_${randomUUID().slice(0, 12)}`;
		const nowMs = this.now();
		const { chain } = request;
		const canonical = request.canonicalToolName ?? request.toolName;

		const deny = async (code: ToolGateDenyCode, reason: string): Promise<ToolGateDecision> => {
			await this.emitGateAudit(auditId, nowMs, request, canonical, "denied", code, reason);
			return { allowed: false, decision: "deny", code, reason, auditId };
		};

		// Stage 1: Chain expiry & hard deny
		if (chain.expiresAtMs !== undefined && nowMs > chain.expiresAtMs) {
			return deny("chain_expired", "AuthChain has expired");
		}
		if (isToolDenied(chain.deniedTools, request.toolName, canonical, request.action)) {
			return deny("hard_denied", `Tool "${canonical}" is explicitly denied by AuthChain`);
		}
		for (const cap of request.requiredCapabilities) {
			if (chain.deniedCapabilities.has(cap)) {
				return deny("hard_denied", `Capability "${cap}" is explicitly denied by AuthChain`);
			}
		}

		// Stage 2: Inherited PreToolUse hooks (root-to-leaf, fail-closed on error/timeout)
		let hookAskedReason: string | undefined;
		for (const hook of chain.inheritedHooks) {
			try {
				const hookResult = await runHookWithTimeout(
					hook.id,
					hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
					() => hook.evaluate(request),
				);
				if (hookResult?.decision === "deny") {
					return deny(
						(hookResult.code as ToolGateDenyCode | undefined) ?? "hook_denied",
						hookResult.reason,
					);
				}
				if (hookResult?.decision === "ask" && hookAskedReason === undefined) {
					hookAskedReason = hookResult.reason;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return deny("hook_error", `PreToolUse hook "${hook.id}" failed closed: ${message}`);
			}
		}

		// Stage 3: Constructive surface isolation & capability/admin verification
		switch (chain.surface) {
			case "chat": {
				if (
					hasReservedToolName(request, canonical, RESERVED_CODING_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_GOAL_ONLY_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_REALTIME_ONLY_TOOL_NAMES) ||
					request.toolName === "parent_steer" ||
					canonical === "parent_steer"
				) {
					return deny("surface_isolated", `Tool "${canonical}" is forbidden on "chat" surface`);
				}
				break;
			}
			case "sidechat": {
				return deny("surface_isolated", `Tool "${canonical}" is forbidden on "sidechat" surface`);
			}
			case "workspace":
			case "coding":
			case "maintenance": {
				if (
					hasReservedToolName(request, canonical, RESERVED_CHAT_ONLY_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_GOAL_ONLY_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_REALTIME_ONLY_TOOL_NAMES)
				) {
					return deny(
						"surface_isolated",
						`Tool "${canonical}" is forbidden on "${chain.surface}" surface`,
					);
				}
				break;
			}
			case "goal": {
				if (
					hasReservedToolName(request, canonical, RESERVED_CODING_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_CHAT_ONLY_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_EXEC_TOOL_NAMES) ||
					hasReservedToolName(request, canonical, RESERVED_REALTIME_ONLY_TOOL_NAMES)
				) {
					return deny("surface_isolated", `Tool "${canonical}" is forbidden on "goal" surface`);
				}
				break;
			}
			case "realtime": {
				if (
					!RESERVED_REALTIME_ONLY_TOOL_NAMES.has(request.toolName) ||
					!RESERVED_REALTIME_ONLY_TOOL_NAMES.has(canonical)
				) {
					return deny("surface_isolated", `Tool "${canonical}" is forbidden on "realtime" surface`);
				}
				break;
			}
			default: {
				// oxlint-disable-next-line eslint/no-underscore-dangle
				const _exhaustive: never = chain.surface;
				return deny("surface_isolated", `Unhandled surface "${chain.surface}"`);
			}
		}
		if (
			(chain.surface === "goal" || chain.surface === "coding" || chain.surface === "workspace") &&
			request.requiredCapabilities.includes("goal.create")
		) {
			return deny("surface_isolated", `Surface "${chain.surface}" cannot create new goals`);
		}
		const needsAdmin =
			request.requiresAdmin === true ||
			request.requiredCapabilities.some((cap) => ADMIN_ONLY_CAPABILITIES.has(cap));
		if (needsAdmin && (!chain.principal.isAdmin || chain.tainted)) {
			return deny(
				"admin_required",
				chain.tainted
					? `Tool "${canonical}" denied because AuthChain is tainted (${chain.taintReason ?? "mixed_steer"})`
					: `Tool "${canonical}" requires an untainted admin principal`,
			);
		}
		for (const cap of request.requiredCapabilities) {
			if (!chain.effectiveCapabilities.has(cap)) {
				return deny(
					"missing_capability",
					`AuthChain lacks required capability "${cap}" for tool "${canonical}"`,
				);
			}
		}

		// Stage 4: Approval / escalation
		const approvalReason =
			hookAskedReason ??
			(request.requiresApproval === true ? `Tool "${canonical}" requires approval` : undefined);
		if (approvalReason !== undefined) {
			if (this.approvalHandler === undefined) {
				return deny("approval_required_unavailable", approvalReason);
			}
			try {
				const approval = await this.approvalHandler(request, approvalReason);
				if (!approval.approved) {
					return deny("approval_denied", approval.reason ?? approvalReason);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return deny("approval_denied", `Approval handler failed closed: ${message}`);
			}
		}

		// Stage 5: Allow + Phase 1 audit
		await this.emitGateAudit(auditId, nowMs, request, canonical, "allowed", "allowed", undefined);
		return { allowed: true, decision: "allow", code: "allowed", auditId };
	}

	async recordOutcome(
		auditId: string,
		request: ToolGateRequest,
		outcome: {
			readonly ok: boolean;
			readonly durationMs: number;
			readonly reason?: string | undefined;
			readonly outcomeMeta?: Readonly<Record<string, JsonValue>> | undefined;
		},
	): Promise<void> {
		if (this.auditSink === undefined) return;
		const canonical = request.canonicalToolName ?? request.toolName;
		const record: ToolPolicyAuditRecord = {
			auditId,
			phase: "outcome",
			timestampMs: this.now(),
			chainId: request.chain.chainId,
			rootConversationId: request.chain.rootConversationId,
			toolName: request.toolName,
			canonicalToolName: canonical,
			...(request.action !== undefined ? { action: request.action } : {}),
			surface: request.chain.surface,
			principal: request.chain.principal,
			actorKind: request.actorKind ?? "agent",
			...(request.originSessionId !== undefined
				? { originSessionId: request.originSessionId }
				: {}),
			lineage: request.chain.lineage,
			result: outcome.ok ? "ok" : "failed",
			code: outcome.ok ? "ok" : "execution_failed",
			...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
			durationMs: outcome.durationMs,
			...(outcome.outcomeMeta !== undefined ? { outcomeMeta: outcome.outcomeMeta } : {}),
		};
		await this.auditSink(record);
	}

	private async emitGateAudit(
		auditId: string,
		timestampMs: number,
		request: ToolGateRequest,
		canonical: string,
		result: "allowed" | "denied",
		code: string,
		reason: string | undefined,
	): Promise<void> {
		if (this.auditSink === undefined) return;
		let sanitizedArgs: JsonValue | undefined;
		if (request.sanitizeArgsForAudit !== undefined) {
			try {
				sanitizedArgs = request.sanitizeArgsForAudit(request.args);
			} catch {
				sanitizedArgs = "[redacted:sanitizer_error]";
			}
		}
		const record: ToolPolicyAuditRecord = {
			auditId,
			phase: "gate",
			timestampMs,
			chainId: request.chain.chainId,
			rootConversationId: request.chain.rootConversationId,
			toolName: request.toolName,
			canonicalToolName: canonical,
			...(request.action !== undefined ? { action: request.action } : {}),
			surface: request.chain.surface,
			principal: request.chain.principal,
			actorKind: request.actorKind ?? "agent",
			...(request.originSessionId !== undefined
				? { originSessionId: request.originSessionId }
				: {}),
			lineage: request.chain.lineage,
			result,
			code,
			...(reason !== undefined ? { reason } : {}),
			...(sanitizedArgs !== undefined ? { sanitizedArgs } : {}),
		};
		await this.auditSink(record);
	}
}
