import { randomUUID } from "node:crypto";
import type {
	AgentCapability,
	AgentSurface,
	AuthChain,
	AuthChatKind,
	AuthLineageEntry,
	AuthPreToolHook,
	AuthPrincipal,
} from "./types.ts";

export class AuthChainViolationError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "AuthChainViolationError";
		this.code = code;
	}
}

/**
 * Static allowed surface transitions when spawning a child agent.
 * Coding workspaces may only spawn non-workspace read-only/maintenance helpers;
 * Goals, sidechat, and maintenance agents cannot spawn any children.
 */
export const SURFACE_TRANSITIONS: Readonly<Record<AgentSurface, ReadonlySet<AgentSurface>>> = {
	chat: new Set<AgentSurface>([
		"workspace",
		"coding",
		"goal",
		"sidechat",
		"maintenance",
		"realtime",
	]),
	workspace: new Set<AgentSurface>(["sidechat", "maintenance"]),
	coding: new Set<AgentSurface>(["sidechat", "maintenance"]),
	goal: new Set<AgentSurface>(),
	sidechat: new Set<AgentSurface>(),
	maintenance: new Set<AgentSurface>(),
	realtime: new Set<AgentSurface>(["goal"]),
};

/** Capabilities that require an untainted admin principal. */
export const ADMIN_ONLY_CAPABILITIES: ReadonlySet<AgentCapability> = new Set<AgentCapability>([
	"admin.host",
	"admin.config",
	"admin.runtime",
	"admin.mcp",
	"device.shell",
	"code.run.network",
]);

/** Capabilities preserved after a mixed-steer taint (strict allowlist). */
export const TAINT_SAFE_CAPABILITIES: ReadonlySet<AgentCapability> = new Set<AgentCapability>([
	"chat.reply",
	"memory.read",
]);

/** Default capabilities granted to a root Realtime Co-Pilot AuthChain. */
export const DEFAULT_REALTIME_CAPABILITIES: readonly AgentCapability[] = [
	"chat.reply",
	"memory.read",
	"device.observe",
	"device.act",
	"goal.create",
	"goal.control",
];

/** Capabilities permanently denied on Realtime chains and every chain derived from them. */
export const REALTIME_DENIED_CAPABILITIES: readonly AgentCapability[] = [
	"device.shell",
	"code.run",
	"code.run.network",
	"workspace.read",
	"workspace.write",
	"workspace.exec",
	"admin.host",
	"admin.config",
	"admin.runtime",
	"admin.mcp",
	"memory.write",
	"subagent.spawn",
	"plugin.invoke",
	"task.manage",
];

/** Tool names permanently denied on Realtime chains and every chain derived from them. */
export const REALTIME_DENIED_TOOLS: readonly string[] = ["device_exec", "device-control.exec"];

export function applyPermanentSurfaceDenials(
	surface: AgentSurface,
	deniedCapabilities: Set<AgentCapability>,
	deniedTools: Set<string>,
): void {
	if (surface !== "realtime") return;
	for (const capability of REALTIME_DENIED_CAPABILITIES) {
		deniedCapabilities.add(capability);
	}
	for (const tool of REALTIME_DENIED_TOOLS) {
		deniedTools.add(tool);
	}
}

const KNOWN_CHAT_KINDS: ReadonlySet<string> = new Set<AuthChatKind>([
	"private",
	"group",
	"webui",
	"workspace",
	"goal",
	"internal",
]);

export function normalizeAuthChatKind(raw: string | undefined): AuthChatKind {
	if (raw !== undefined && KNOWN_CHAT_KINDS.has(raw)) {
		return raw as AuthChatKind;
	}
	return "internal";
}

export function isValidSurfaceTransition(parent: AgentSurface, child: AgentSurface): boolean {
	return SURFACE_TRANSITIONS[parent].has(child);
}

export interface CreateRootAuthChainInput {
	readonly rootConversationId: string;
	readonly agentId?: string | undefined;
	readonly profileId: string;
	readonly surface: AgentSurface;
	readonly principal: AuthPrincipal;
	readonly requestedCapabilities: Iterable<AgentCapability>;
	readonly deniedCapabilities?: Iterable<AgentCapability> | undefined;
	readonly deniedTools?: Iterable<string> | undefined;
	readonly hooks?: readonly AuthPreToolHook[] | undefined;
	readonly tainted?: boolean | undefined;
	readonly taintReason?: string | undefined;
	readonly expiresAtMs?: number | undefined;
	readonly nowMs?: number | undefined;
	/** ConversationPolicy flags that constrain root capabilities. */
	readonly policyFlags?:
		| {
				readonly sandboxWorkspaceEnabled?: boolean | undefined;
				readonly workspaceDelegationEnabled?: boolean | undefined;
		  }
		| undefined;
}

export function createRootAuthChain(input: CreateRootAuthChainInput): AuthChain {
	const nowMs = input.nowMs ?? Date.now();
	const tainted = input.tainted === true;
	const deniedCapabilities = new Set<AgentCapability>(input.deniedCapabilities ?? []);
	const deniedTools = new Set<string>(input.deniedTools ?? []);
	applyPermanentSurfaceDenials(input.surface, deniedCapabilities, deniedTools);
	const normalizedChatKind = normalizeAuthChatKind(input.principal.chatKind);

	const principal: AuthPrincipal = {
		...input.principal,
		chatKind: normalizedChatKind,
		isAdmin: tainted ? false : input.principal.isAdmin === true,
		id: tainted ? null : input.principal.id,
	};

	const effective = new Set<AgentCapability>();
	for (const cap of input.requestedCapabilities) {
		if (deniedCapabilities.has(cap)) continue;
		if (tainted && !TAINT_SAFE_CAPABILITIES.has(cap)) continue;
		if (ADMIN_ONLY_CAPABILITIES.has(cap) && (!principal.isAdmin || tainted)) continue;
		if (
			cap === "code.run" &&
			input.policyFlags?.sandboxWorkspaceEnabled === false &&
			input.surface === "chat"
		) {
			continue;
		}
		if (
			cap === "workspace.exec" &&
			(!principal.isAdmin || tainted) &&
			input.policyFlags?.workspaceDelegationEnabled !== true
		) {
			continue;
		}
		effective.add(cap);
	}

	const rootEntry: AuthLineageEntry = {
		agentId: input.agentId ?? `agent_${randomUUID().slice(0, 12)}`,
		profileId: input.profileId,
		surface: input.surface,
		depth: 0,
		spawnedAtMs: nowMs,
	};

	return {
		chainId: `chain_${randomUUID().slice(0, 12)}`,
		rootConversationId: input.rootConversationId,
		principal,
		surface: input.surface,
		effectiveCapabilities: effective,
		deniedCapabilities,
		deniedTools,
		inheritedHooks: [...(input.hooks ?? [])],
		lineage: [rootEntry],
		tainted,
		...(input.taintReason !== undefined ? { taintReason: input.taintReason } : {}),
		...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
	};
}

export interface DeriveChildAuthChainInput {
	readonly agentId?: string | undefined;
	readonly profileId: string;
	readonly surface: AgentSurface;
	readonly requestedCapabilities: Iterable<AgentCapability>;
	readonly retainAdmin?: boolean | undefined;
	readonly denyCapabilities?: Iterable<AgentCapability> | undefined;
	readonly denyTools?: Iterable<string> | undefined;
	readonly hooks?: readonly AuthPreToolHook[] | undefined;
	readonly expiresAtMs?: number | undefined;
	readonly nowMs?: number | undefined;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return Math.min(a, b);
}

/**
 * Monotonically attenuates a parent AuthChain for a child subagent.
 * Guarantees:
 * - Static surface transition compliance
 * - Child isAdmin = parent.isAdmin && !parent.tainted && spec.retainAdmin === true
 * - Effective(child) = (Effective(parent) ∩ Requested(child)) \ Denied(child)
 * - Parent deniedTools, deniedCapabilities, and PreToolUse hooks are strictly inherited
 */
export function deriveChildAuthChain(
	parent: AuthChain,
	spec: DeriveChildAuthChainInput,
): AuthChain {
	if (!isValidSurfaceTransition(parent.surface, spec.surface)) {
		throw new AuthChainViolationError(
			"invalid_surface_transition",
			`Surface "${parent.surface}" cannot spawn child on surface "${spec.surface}"`,
		);
	}

	const nowMs = spec.nowMs ?? Date.now();
	const childIsAdmin = parent.principal.isAdmin && !parent.tainted && spec.retainAdmin === true;

	const deniedCapabilities = new Set<AgentCapability>(parent.deniedCapabilities);
	for (const cap of spec.denyCapabilities ?? []) {
		deniedCapabilities.add(cap);
	}

	const deniedTools = new Set<string>(parent.deniedTools);
	for (const tool of spec.denyTools ?? []) {
		deniedTools.add(tool);
	}
	applyPermanentSurfaceDenials(parent.surface, deniedCapabilities, deniedTools);
	applyPermanentSurfaceDenials(spec.surface, deniedCapabilities, deniedTools);

	const effective = new Set<AgentCapability>();
	for (const cap of spec.requestedCapabilities) {
		if (!parent.effectiveCapabilities.has(cap)) continue;
		if (deniedCapabilities.has(cap)) continue;
		if (parent.tainted && !TAINT_SAFE_CAPABILITIES.has(cap)) continue;
		if (ADMIN_ONLY_CAPABILITIES.has(cap) && !childIsAdmin) continue;
		effective.add(cap);
	}

	const childPrincipal: AuthPrincipal = {
		...parent.principal,
		isAdmin: childIsAdmin,
	};

	const entry: AuthLineageEntry = {
		agentId: spec.agentId ?? `agent_${randomUUID().slice(0, 12)}`,
		profileId: spec.profileId,
		surface: spec.surface,
		depth: parent.lineage.length,
		spawnedAtMs: nowMs,
	};

	const expiresAtMs = minDefined(parent.expiresAtMs, spec.expiresAtMs);

	return {
		chainId: `chain_${randomUUID().slice(0, 12)}`,
		rootConversationId: parent.rootConversationId,
		principal: childPrincipal,
		surface: spec.surface,
		effectiveCapabilities: effective,
		deniedCapabilities,
		deniedTools,
		inheritedHooks: [...parent.inheritedHooks, ...(spec.hooks ?? [])],
		lineage: [...parent.lineage, entry],
		tainted: parent.tainted,
		...(parent.taintReason !== undefined ? { taintReason: parent.taintReason } : {}),
		...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
	};
}

/**
 * Returns true if an incoming steer principal conflicts with the active chain's principal,
 * requiring fail-closed tainting of the active merged run.
 */
export function isMixedSteerPrincipal(
	active: AuthPrincipal,
	incoming: AuthPrincipal | undefined,
): boolean {
	if (incoming === undefined) return true;
	if (incoming.id === null || active.id === null) return true;
	if (incoming.id !== active.id) return true;
	if (incoming.kind !== active.kind) return true;
	return false;
}

/**
 * Fail-closed allowlist tainting: strips admin status, clears principal id, and restricts
 * effective capabilities strictly to TAINT_SAFE_CAPABILITIES.
 */
export function taintAuthChain(chain: AuthChain, reason: string): AuthChain {
	const safeCaps = new Set<AgentCapability>();
	for (const cap of chain.effectiveCapabilities) {
		if (TAINT_SAFE_CAPABILITIES.has(cap) && !chain.deniedCapabilities.has(cap)) {
			safeCaps.add(cap);
		}
	}
	return {
		...chain,
		principal: {
			...chain.principal,
			isAdmin: false,
			id: null,
		},
		effectiveCapabilities: safeCaps,
		tainted: true,
		taintReason: chain.taintReason ?? reason,
	};
}

/** Returns true if `ancestorAgentId` appears in `target.lineage` before the leaf agent. */
export function isAncestorInLineage(ancestorAgentId: string, target: AuthChain): boolean {
	for (let i = 0; i < target.lineage.length - 1; i += 1) {
		if (target.lineage[i]?.agentId === ancestorAgentId) {
			return true;
		}
	}
	return false;
}

/** Returns the current (leaf) agent ID from a chain's lineage. */
export function currentAgentId(chain: AuthChain): string {
	return chain.lineage[chain.lineage.length - 1]?.agentId ?? chain.chainId;
}
