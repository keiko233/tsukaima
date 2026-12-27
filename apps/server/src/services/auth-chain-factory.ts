import {
	createRootAuthChain,
	DEFAULT_REALTIME_CAPABILITIES,
	normalizeAuthChatKind,
	type AgentCapability,
	type AgentSurface,
	type AuthChain,
	type AuthPreToolHook,
	type AuthPrincipalKind,
	type ToolPolicyAuditRecord,
	type ToolPolicyAuditSink,
} from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { ResolvedImCallerContext } from "./im-caller-context.ts";

export const DEFAULT_CHAT_CAPABILITIES: readonly AgentCapability[] = [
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
];

export const DEFAULT_CODING_CAPABILITIES: readonly AgentCapability[] = [
	"workspace.read",
	"workspace.write",
	"workspace.exec",
	"code.run",
	"memory.read",
	"subagent.spawn",
	"admin.runtime",
	"plugin.invoke",
	"task.manage",
];

export const DEFAULT_GOAL_CAPABILITIES: readonly AgentCapability[] = [
	"device.observe",
	"device.act",
	"device.shell",
	"plugin.invoke",
	"task.manage",
];

export { DEFAULT_REALTIME_CAPABILITIES };

export function defaultCapabilitiesForSurface(surface: AgentSurface): readonly AgentCapability[] {
	switch (surface) {
		case "chat":
			return DEFAULT_CHAT_CAPABILITIES;
		case "workspace":
		case "coding":
			return DEFAULT_CODING_CAPABILITIES;
		case "goal":
			return DEFAULT_GOAL_CAPABILITIES;
		case "sidechat":
			return [];
		case "maintenance":
			return ["memory.read", "memory.write", "task.manage"];
		case "realtime":
			return DEFAULT_REALTIME_CAPABILITIES;
	}
}

export interface BuildRootAuthChainInput {
	readonly rootConversationId: string;
	readonly surface: AgentSurface;
	readonly caller: ResolvedImCallerContext;
	readonly profileId?: string | undefined;
	readonly principalKind?: AuthPrincipalKind | undefined;
	readonly requestedCapabilities?: readonly AgentCapability[] | undefined;
	readonly deniedCapabilities?: readonly AgentCapability[] | undefined;
	readonly deniedTools?: readonly string[] | undefined;
	readonly hooks?: readonly AuthPreToolHook[] | undefined;
	readonly tainted?: boolean | undefined;
	readonly taintReason?: string | undefined;
	readonly policyFlags?:
		| {
				readonly sandboxWorkspaceEnabled?: boolean | undefined;
				readonly workspaceDelegationEnabled?: boolean | undefined;
		  }
		| undefined;
}

function inferPrincipalKind(
	caller: ResolvedImCallerContext,
	explicit: AuthPrincipalKind | undefined,
): AuthPrincipalKind {
	if (explicit !== undefined) return explicit;
	if (caller.chatKind === "webui") return "web";
	if (caller.chatKind === "goal") return "goal_owner";
	if (caller.chatKind === "private" || caller.chatKind === "group") return "im";
	return "system";
}

/**
 * Canonical server factory converting a resolved caller context + ConversationPolicy flags into
 * a fail-closed root AuthChain.
 */
export function buildRootAuthChainFromCaller(input: BuildRootAuthChainInput): AuthChain {
	const { caller, surface } = input;
	const chatKind = normalizeAuthChatKind(caller.chatKind);
	const isAdmin =
		input.tainted === true
			? false
			: chatKind === "webui"
				? caller.isAdmin !== false
				: caller.isAdmin === true;

	const principalId =
		input.principalKind === "system"
			? null
			: (caller.senderPlatformId ?? (chatKind === "webui" && isAdmin ? "webui-admin" : null));

	return createRootAuthChain({
		rootConversationId: input.rootConversationId,
		profileId: input.profileId ?? surface,
		surface,
		principal: {
			kind: inferPrincipalKind(caller, input.principalKind),
			id: principalId,
			isAdmin,
			chatKind,
			...(caller.channelId !== undefined ? { channelId: caller.channelId } : {}),
			...(caller.platformConversationId !== undefined
				? { platformConversationId: caller.platformConversationId }
				: {}),
			...(caller.domainConversationId !== undefined
				? { sessionId: caller.domainConversationId }
				: {}),
		},
		requestedCapabilities: input.requestedCapabilities ?? defaultCapabilitiesForSurface(surface),
		...(input.deniedCapabilities !== undefined
			? { deniedCapabilities: input.deniedCapabilities }
			: {}),
		...(input.deniedTools !== undefined ? { deniedTools: input.deniedTools } : {}),
		...(input.hooks !== undefined ? { hooks: input.hooks } : {}),
		...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
		...(input.taintReason !== undefined ? { taintReason: input.taintReason } : {}),
		...(input.policyFlags !== undefined ? { policyFlags: input.policyFlags } : {}),
	});
}

/**
 * Bridges ToolPolicyGate two-phase audit records into Tsukaima's AuditEntry sink.
 */
export function createServerAuditSink(
	audit: ((entry: AuditEntry) => Promise<void> | void) | undefined,
): ToolPolicyAuditSink | undefined {
	if (audit === undefined) return undefined;
	return async (record: ToolPolicyAuditRecord): Promise<void> => {
		const actionPrefix = record.canonicalToolName.replaceAll("_", "-");
		const suffix = record.phase === "gate" ? record.result : record.result;
		await audit({
			action: `${actionPrefix}.${suffix}`,
			actorId: record.principal.id ?? "unknown",
			actorKind: record.actorKind,
			result: record.result === "denied" ? "denied" : record.result === "failed" ? "failed" : "ok",
			targetKind: "tool",
			payload: {
				auditId: record.auditId,
				chainId: record.chainId,
				code: record.code,
				conversationId: record.rootConversationId,
				lineageDepth: record.lineage.length,
				phase: record.phase,
				result: record.result,
				surface: record.surface,
				toolName: record.canonicalToolName,
				...(record.action !== undefined ? { toolAction: record.action } : {}),
				...(record.principal.chatKind !== undefined ? { chatKind: record.principal.chatKind } : {}),
				...(record.principal.channelId !== undefined
					? { channelId: record.principal.channelId }
					: {}),
				...(record.originSessionId !== undefined
					? { originSessionId: record.originSessionId }
					: {}),
				...(record.reason !== undefined ? { reason: record.reason } : {}),
				...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
				...(record.sanitizedArgs !== undefined ? { args: record.sanitizedArgs } : {}),
				...(record.outcomeMeta !== undefined ? { outcome: record.outcomeMeta } : {}),
			},
		});
	};
}
