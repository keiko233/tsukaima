import type { MessageDeliveryMode, ThinkingLevel, WorkspaceKind } from "@tsukaima/contracts";

/**
 * Governed delegation tools exposed to authorized IM conversations (`private`/`group` when
 * `policy.workspaceDelegationEnabled === true`). Strictly excludes coding tools and prompt hooks.
 */
export const IM_WORKSPACE_DELEGATION_TOOL_NAMES = [
	"workspace_spawn",
	"workspace_status",
	"workspace_send",
	"session_lookup",
] as const;

/** Isolated document/data workspaces available to ordinary private/group chat participants. */
export const SANDBOX_WORKSPACE_TOOL_NAMES = [
	"sandbox_spawn",
	"sandbox_status",
	"sandbox_send",
] as const;

/** Hard cap on active sandbox workspaces per parent conversation. */
export const SANDBOX_MAX_ACTIVE_PER_PARENT = 10;

export interface WorkspaceCallerAuthorization {
	readonly allowed: boolean;
	readonly callerId?: string;
	readonly channelId?: string;
	readonly chatKind?: string;
	readonly isAdmin?: boolean;
	readonly platformConversationId?: string;
	readonly reason?: string;
	readonly sessionId?: string;
}

export interface WorkspaceModelSelection {
	readonly modelId?: string;
	readonly providerId?: string;
}

export interface CreateWorkspaceResult {
	readonly chatId: string;
	readonly sessionId: string;
	readonly taskId: string | null;
	readonly workspaceKind: WorkspaceKind;
}

export interface SandboxRequester {
	readonly isAdmin: boolean;
	readonly senderPlatformId: string | undefined;
}

/**
 * Narrow port consumed by `workspace-tools.ts` so tool registrations never import the
 * full `WorkspaceService` implementation (breaking the 3-way workspace cycle).
 */
export interface WorkspaceToolServicePort {
	spawnFromSession(
		sourceSessionId: string,
		input: {
			readonly autoStageRecentFiles?: boolean;
			readonly baseRef?: string;
			readonly fileNames?: readonly string[];
			readonly goal?: string;
			readonly model?: WorkspaceModelSelection;
			readonly requestedBy?: string;
			readonly tags?: readonly string[];
			readonly thinking?: ThinkingLevel;
			readonly mediaIds?: readonly string[];
			readonly workspaceKind?: WorkspaceKind;
		},
	): Promise<CreateWorkspaceResult>;
	status(input: {
		readonly sessionId?: string;
		readonly taskId?: string;
	}): Promise<Record<string, unknown>>;
	sendToWorkspace(input: {
		readonly deliveryMode?: MessageDeliveryMode;
		readonly fileNames?: readonly string[];
		readonly mediaIds?: readonly string[];
		readonly sourceSessionId?: string;
		readonly sessionId: string;
		readonly text: string;
	}): Promise<Record<string, unknown>>;
	sandboxStatus(input: {
		readonly requester: SandboxRequester;
		readonly sessionId: string;
		readonly sourceSessionId: string;
	}): Promise<Record<string, unknown>>;
	sandboxSend(input: {
		readonly deliveryMode?: MessageDeliveryMode;
		readonly fileNames?: readonly string[];
		readonly mediaIds?: readonly string[];
		readonly requester: SandboxRequester;
		readonly sessionId: string;
		readonly sourceSessionId: string;
		readonly text: string;
	}): Promise<Record<string, unknown>>;
}

export function titleFromGoal(goal: string): string {
	const firstLine = goal.trim().split("\n")[0]?.trim() || "Workspace task";
	return firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 117)}...`;
}

export function normalizeTags(value: readonly string[] | undefined): string[] {
	return [
		...new Set(
			(value ?? [])
				.map((tag) => tag.trim().toLowerCase())
				.filter((tag) => tag.length > 0 && tag.length <= 128),
		),
	].slice(0, 12);
}

export function parseTags(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((tag): tag is string => typeof tag === "string")
			: [];
	} catch {
		return [];
	}
}
