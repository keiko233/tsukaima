import {
	authChainSnapshotSchema,
	type AuthChainSnapshot,
	type AuthLineageEntrySnapshot,
	type AuthPrincipalSnapshot,
} from "@tsukaima/contracts";
import {
	ADMIN_ONLY_CAPABILITIES,
	AuthChainViolationError,
	TAINT_SAFE_CAPABILITIES,
	applyPermanentSurfaceDenials,
	normalizeAuthChatKind,
} from "./auth-chain.ts";
import type {
	AgentCapability,
	AgentSurface,
	AuthChain,
	AuthLineageEntry,
	AuthPreToolHook,
	AuthPrincipal,
} from "./types.ts";

const KNOWN_CAPABILITIES: ReadonlySet<string> = new Set<AgentCapability>([
	"chat.reply",
	"memory.read",
	"memory.write",
	"code.run",
	"code.run.network",
	"workspace.read",
	"workspace.write",
	"workspace.exec",
	"goal.create",
	"goal.control",
	"device.observe",
	"device.act",
	"device.shell",
	"admin.host",
	"admin.config",
	"admin.runtime",
	"admin.mcp",
	"subagent.spawn",
	"plugin.invoke",
	"task.manage",
]);

function normalizeSurface(surface: AuthChainSnapshot["surface"]): AgentSurface {
	return surface;
}

/**
 * Serializes an in-memory AuthChain into a schema-validated JSON snapshot suitable for
 * persistence in `agent_links`, `workspace_sessions`, or `goals`.
 */
export function serializeAuthChain(chain: AuthChain): AuthChainSnapshot {
	const principal: AuthPrincipalSnapshot = {
		kind: chain.principal.kind,
		id: chain.tainted ? null : chain.principal.id,
		isAdmin: chain.tainted ? false : chain.principal.isAdmin,
		...(chain.principal.channelId !== undefined ? { channelId: chain.principal.channelId } : {}),
		...(chain.principal.chatKind !== undefined ? { chatKind: chain.principal.chatKind } : {}),
		...(chain.principal.platformConversationId !== undefined
			? { platformConversationId: chain.principal.platformConversationId }
			: {}),
		...(chain.principal.sessionId !== undefined ? { sessionId: chain.principal.sessionId } : {}),
	};

	const lineage: AuthLineageEntrySnapshot[] = chain.lineage.map((entry) => ({
		agentId: entry.agentId,
		profileId: entry.profileId,
		surface: entry.surface,
		depth: entry.depth,
		spawnedAtMs: entry.spawnedAtMs,
	}));

	return {
		version: 1,
		chainId: chain.chainId,
		rootConversationId: chain.rootConversationId,
		principal,
		surface: chain.surface,
		effectiveCapabilities: [...chain.effectiveCapabilities],
		deniedCapabilities: [...chain.deniedCapabilities],
		deniedTools: [...chain.deniedTools],
		inheritedHookIds: chain.inheritedHooks.map((hook) => hook.id),
		lineage,
		tainted: chain.tainted,
		...(chain.taintReason !== undefined ? { taintReason: chain.taintReason } : {}),
		...(chain.expiresAtMs !== undefined ? { expiresAtMs: chain.expiresAtMs } : {}),
	};
}

export function serializeAuthChainJson(chain: AuthChain): string {
	return JSON.stringify(serializeAuthChain(chain));
}

export function parseAuthChainSnapshot(
	rawJson: string | null | undefined,
): AuthChainSnapshot | undefined {
	if (rawJson === undefined || rawJson === null || rawJson.trim().length === 0) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return undefined;
	}
	const result = authChainSnapshotSchema.safeParse(parsed);
	return result.success ? result.data : undefined;
}

export interface RehydrateAuthChainOptions {
	/** Registry of active PreToolUse hooks keyed by hook ID. Missing IDs fail closed. */
	readonly hookRegistry?: ReadonlyMap<string, AuthPreToolHook> | undefined;
}

/**
 * Rehydrates a persisted AuthChainSnapshot back into an enforceable AuthChain.
 *
 * Security invariants enforced on rehydration (fail-closed):
 * - Every `inheritedHookId` MUST resolve in `hookRegistry`; missing hooks throw
 *   `AuthChainViolationError("missing_inherited_hook")` so policy hooks are never silently dropped.
 * - Tainted chains always strip `isAdmin`, null `principal.id`, and restrict capabilities to
 *   `TAINT_SAFE_CAPABILITIES`.
 * - Non-admin principals always strip `ADMIN_ONLY_CAPABILITIES`.
 * - Unknown capabilities are dropped.
 */
export function rehydrateAuthChain(
	snapshot: AuthChainSnapshot,
	options: RehydrateAuthChainOptions = {},
): AuthChain {
	const hookRegistry = options.hookRegistry ?? new Map<string, AuthPreToolHook>();
	const inheritedHooks: AuthPreToolHook[] = [];
	for (const hookId of snapshot.inheritedHookIds) {
		const hook = hookRegistry.get(hookId);
		if (hook === undefined) {
			throw new AuthChainViolationError(
				"missing_inherited_hook",
				`Cannot rehydrate AuthChain "${snapshot.chainId}": required PreToolUse hook "${hookId}" is not registered`,
			);
		}
		inheritedHooks.push(hook);
	}

	const tainted = snapshot.tainted === true;
	const isAdmin = tainted ? false : snapshot.principal.isAdmin === true;
	const principal: AuthPrincipal = {
		kind: snapshot.principal.kind,
		id: tainted ? null : snapshot.principal.id,
		isAdmin,
		...(snapshot.principal.channelId !== undefined
			? { channelId: snapshot.principal.channelId }
			: {}),
		...(snapshot.principal.chatKind !== undefined
			? { chatKind: normalizeAuthChatKind(snapshot.principal.chatKind) }
			: {}),
		...(snapshot.principal.platformConversationId !== undefined
			? { platformConversationId: snapshot.principal.platformConversationId }
			: {}),
		...(snapshot.principal.sessionId !== undefined
			? { sessionId: snapshot.principal.sessionId }
			: {}),
	};

	const deniedCapabilities = new Set<AgentCapability>();
	for (const rawCap of snapshot.deniedCapabilities) {
		if (KNOWN_CAPABILITIES.has(rawCap)) {
			deniedCapabilities.add(rawCap as AgentCapability);
		}
	}
	const deniedTools = new Set<string>(snapshot.deniedTools);
	for (const entry of snapshot.lineage) {
		applyPermanentSurfaceDenials(entry.surface, deniedCapabilities, deniedTools);
	}
	applyPermanentSurfaceDenials(snapshot.surface, deniedCapabilities, deniedTools);

	const effectiveCapabilities = new Set<AgentCapability>();
	for (const rawCap of snapshot.effectiveCapabilities) {
		if (!KNOWN_CAPABILITIES.has(rawCap)) continue;
		const cap = rawCap as AgentCapability;
		if (deniedCapabilities.has(cap)) continue;
		if (tainted && !TAINT_SAFE_CAPABILITIES.has(cap)) continue;
		if (ADMIN_ONLY_CAPABILITIES.has(cap) && !isAdmin) continue;
		effectiveCapabilities.add(cap);
	}

	const lineage: AuthLineageEntry[] = snapshot.lineage.map((entry) => ({
		agentId: entry.agentId,
		profileId: entry.profileId,
		surface: normalizeSurface(entry.surface),
		depth: entry.depth,
		spawnedAtMs: entry.spawnedAtMs,
	}));

	return {
		chainId: snapshot.chainId,
		rootConversationId: snapshot.rootConversationId,
		principal,
		surface: normalizeSurface(snapshot.surface),
		effectiveCapabilities,
		deniedCapabilities,
		deniedTools,
		inheritedHooks,
		lineage,
		tainted,
		...(snapshot.taintReason !== undefined ? { taintReason: snapshot.taintReason } : {}),
		...(snapshot.expiresAtMs !== undefined ? { expiresAtMs: snapshot.expiresAtMs } : {}),
	};
}
