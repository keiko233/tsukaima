import type { ConversationPolicy, MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import {
	providerSafeToolName,
	type PluginContext,
	type PluginLogger,
	type ToolInvocationContext,
	type ToolResult,
} from "@tsukaima/sdk";
import { previewText } from "../../logging.ts";
import { MEMORY_SERVICE_BINDING, type MemoryService } from "../../services/memory-service.ts";

export const MAX_RECALL_LIMIT = 20;
const MAX_PREVIEW_LENGTH = 120;
const GOAL_LEGACY_MUTATION_TOOLS = new Set([
	"memory.save",
	"memory_save",
	"memory.update",
	"memory_update",
	"memory.forget",
	"memory_forget",
]);

export interface ResolvedMemoryTool {
	readonly policy: ConversationPolicy;
	readonly service: MemoryService;
	readonly session: { id: string; kind: string };
}

export function toolsLogger(context: PluginContext): PluginLogger {
	return context.logger.child?.("tools") ?? context.logger;
}

export function preview(value: string | undefined): string | undefined {
	return value === undefined ? undefined : previewText(value, MAX_PREVIEW_LENGTH);
}

export function elapsedMs(startedAt: number): number {
	return Math.round(performance.now() - startedAt);
}

export function text(value: string): ToolResult {
	return { content: [{ text: value, type: "text" }] };
}

export function inputString(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function inputRawString(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" ? value : undefined;
}

export function inputNumber(input: Record<string, unknown>, key: string): number | undefined {
	const value = input[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function inputBoolean(input: Record<string, unknown>, key: string): boolean | undefined {
	const value = input[key];
	return typeof value === "boolean" ? value : undefined;
}

export function inputScope(input: Record<string, unknown>): MemoryScope | undefined {
	const value = input.scope;
	return value === "global" ||
		value === "persona" ||
		value === "user" ||
		value === "conversation" ||
		value === "project" ||
		value === "ephemeral"
		? value
		: undefined;
}

function allowlistMatches(
	toolName: string,
	allowlist: readonly string[],
	aliases: readonly string[] = [],
): boolean {
	const cleanSafe = providerSafeToolName(toolName);
	return allowlist.some((entry) => {
		if (entry === "*" || entry === toolName || entry === cleanSafe || aliases.includes(entry)) {
			return true;
		}
		if (entry.endsWith(".*")) return toolName.startsWith(`${entry.slice(0, -2)}.`);
		return false;
	});
}

function matchesGoalLegacyMutation(toolName: string, aliases: readonly string[]): boolean {
	return [toolName, ...aliases].some(
		(name) =>
			GOAL_LEGACY_MUTATION_TOOLS.has(name) ||
			GOAL_LEGACY_MUTATION_TOOLS.has(providerSafeToolName(name)),
	);
}

export async function resolveMemoryTool(
	context: PluginContext,
	log: PluginLogger,
	invocation: ToolInvocationContext,
	toolName: string,
	aliases: readonly string[] = [],
): Promise<ResolvedMemoryTool | string> {
	const service = context.dependencies?.get<MemoryService>(MEMORY_SERVICE_BINDING);
	const durableConversationId = invocation.conversationId;
	if (service === undefined) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "service_unavailable",
			tool: toolName,
		});
		return "Memory service is not available.";
	}
	if (durableConversationId === undefined) {
		log.warn("memory tool denied", { reason: "conversation_missing", tool: toolName });
		return "Memory tools require a conversation.";
	}
	const session = await service.sessionByDurableId(durableConversationId);
	if (session === undefined) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "session_missing",
			tool: toolName,
		});
		return "Conversation not found.";
	}
	if (session.kind === "workspace") {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "workspace_surface",
			sessionId: session.id,
			tool: toolName,
		});
		return "Memory tools are not available in workspace sessions.";
	}
	if (session.kind === "goal" && matchesGoalLegacyMutation(toolName, aliases)) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "goal_memory_chroot",
			sessionId: session.id,
			tool: toolName,
		});
		await context.audit?.record({
			action: "memory.tool.denied",
			actorKind: "agent",
			payload: { conversationId: session.id, reason: "goal_memory_chroot", tool: toolName },
			result: "denied",
			targetKind: "memory",
		});
		return "memory.save, memory.update and memory.forget are not available in Goal sessions; use mem_patch on the Goal notebook instead.";
	}
	const lineage = session.kind === "goal" ? await service.goalMemoryLineage(session.id) : undefined;
	const policy: ConversationPolicy | undefined =
		lineage?.policy ?? (await service.policyForConversation(session.id));
	if (policy === undefined) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "policy_missing",
			sessionId: session.id,
			tool: toolName,
		});
		return "Conversation policy not available.";
	}
	const allowedTools = policy.pacing.allowedTools;
	if (allowedTools !== undefined && !allowlistMatches(toolName, allowedTools, aliases)) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "conversation_tool_denied",
			sessionId: session.id,
			tool: toolName,
		});
		await context.audit?.record({
			action: "memory.tool.denied",
			actorKind: "agent",
			payload: { conversationId: session.id, reason: "conversation_tool_denied", tool: toolName },
			result: "denied",
			targetKind: "memory",
		});
		return "Memory tools are not allowed in this conversation.";
	}
	if (policy.memoryEnabled === false) {
		log.warn("memory tool denied", {
			conversationId: durableConversationId,
			reason: "memory_disabled",
			sessionId: session.id,
			tool: toolName,
		});
		await context.audit?.record({
			action: "memory.tool.denied",
			actorKind: "agent",
			payload: { conversationId: session.id, reason: "memory_disabled", tool: toolName },
			result: "denied",
			targetKind: "memory",
		});
		return "Memory is disabled for this conversation.";
	}
	return { policy, service, session };
}

export function effectiveWrite(
	resolved: ResolvedMemoryTool,
	requestedScope: MemoryScope | undefined,
): { scope: MemoryScope; status: MemoryStatus } {
	const sharedContext = resolved.session.kind === "group";
	const sharedWritesAllowed = resolved.policy.sharedMemoryWriteEnabled !== false;
	const reviewRequired =
		resolved.policy.memoryReviewRequired === true || (sharedContext && !sharedWritesAllowed);
	const defaultScope: MemoryScope =
		sharedContext && sharedWritesAllowed ? "global" : "conversation";
	const scope: MemoryScope = sharedWritesAllowed
		? (requestedScope ?? defaultScope)
		: requestedScope === "global" || requestedScope === "persona"
			? "conversation"
			: (requestedScope ?? "conversation");
	return { scope, status: reviewRequired ? "pending" : "active" };
}
