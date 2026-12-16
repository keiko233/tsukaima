import { z } from "zod";
import { harnessSessionDescriptorSchema } from "../harness.ts";
import { chatKindSchema } from "./internal.ts";
import { messageSummarySchema, sessionBaselineSchema } from "./messages.ts";

export const workspaceTaskStatusSchema = z.enum([
	"awaiting_approval",
	"approved",
	"cancelled",
	"completed",
	"deploying",
	"failed",
	"in_progress",
	"pending",
]);
export type WorkspaceTaskStatus = z.infer<typeof workspaceTaskStatusSchema>;

export const workspaceTodoStatusSchema = z.enum([
	"pending",
	"in_progress",
	"completed",
	"cancelled",
]);
export type WorkspaceTodoStatus = z.infer<typeof workspaceTodoStatusSchema>;

export const workspaceTodoSchema = z.object({
	content: z.string(),
	createdAt: z.string(),
	id: z.string(),
	sortOrder: z.number().int().nonnegative(),
	status: workspaceTodoStatusSchema,
	updatedAt: z.string(),
});
export type WorkspaceTodo = z.infer<typeof workspaceTodoSchema>;

export const workspaceReferenceSchema = z.object({
	createdAt: z.string(),
	id: z.string(),
	kind: z.string(),
	messageId: z.string().nullable(),
	sessionId: z.string(),
	title: z.string(),
});
export type WorkspaceReference = z.infer<typeof workspaceReferenceSchema>;

export const workspaceKindSchema = z.enum([
	"coding",
	"maintenance",
	"sandbox",
	"mcp_task",
	"compute",
]);
export type WorkspaceKind = z.infer<typeof workspaceKindSchema>;

export const workspaceSummarySchema = z.object({
	baseRef: z.string(),
	chatObjectId: z.string(),
	createdAt: z.string(),
	goal: z.string().nullable(),
	id: z.string(),
	latestMessage: messageSummarySchema.nullable(),
	parentSessionId: z.string().nullable(),
	repositoryRoot: z.string(),
	tags: z.array(z.string()),
	taskId: z.string().nullable(),
	taskStatus: workspaceTaskStatusSchema.nullable(),
	title: z.string(),
	updatedAt: z.string(),
	workspaceKind: workspaceKindSchema,
});
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

export const workspaceProposalSummarySchema = z.object({
	changedFiles: z.array(z.string()),
	id: z.string(),
	requiresRestart: z.boolean(),
	status: z.string(),
	title: z.string(),
});
export type WorkspaceProposalSummary = z.infer<typeof workspaceProposalSummarySchema>;

export const sessionDetailSchema = z.object({
	/** Cross-day handoff baseline for this session; `null` when it carries none. */
	baseline: sessionBaselineSchema.nullable().optional(),
	channelId: z.string().nullable(),
	chat: z.object({
		id: z.string(),
		kind: chatKindSchema,
		platformConversationId: z.string().nullable(),
		status: z.string(),
		title: z.string(),
	}),
	createdAt: z.string(),
	/** Authoritative TanStack AI Harness SSE endpoint and thread identifier for this session. */
	harness: harnessSessionDescriptorSchema.optional(),
	id: z.string(),
	isReceiving: z.boolean(),
	kind: z.string(),
	status: z.string(),
	title: z.string(),
	updatedAt: z.string(),
});
export type SessionDetail = z.infer<typeof sessionDetailSchema>;

export const workspaceDetailSchema = z.object({
	proposals: z.array(workspaceProposalSummarySchema),
	references: z.array(workspaceReferenceSchema),
	session: sessionDetailSchema,
	todos: z.array(workspaceTodoSchema),
	workspace: workspaceSummarySchema,
});
export type WorkspaceDetail = z.infer<typeof workspaceDetailSchema>;

export const sessionContextSectionSchema = z.object({
	key: z.string(),
	label: z.string(),
	text: z.string().optional(),
	tokens: z.number().int().nonnegative(),
});
export type SessionContextSection = z.infer<typeof sessionContextSectionSchema>;

export const sessionContextToolSchema = z.object({
	deferred: z.boolean(),
	description: z.string(),
	name: z.string(),
	tokens: z.number().int().nonnegative(),
});
export type SessionContextTool = z.infer<typeof sessionContextToolSchema>;

export const sessionContextMemoryItemSchema = z.object({
	id: z.string().nullable(),
	kind: z.string(),
	scope: z.string(),
	summary: z.string(),
	tier: z.enum(["recent", "warm", "long-term"]),
});
export type SessionContextMemoryItem = z.infer<typeof sessionContextMemoryItemSchema>;

export const sessionContextStatsSchema = z.object({
	autocompact: z.object({
		backgroundTokens: z.number().int().nonnegative(),
		bufferTokens: z.number().int().nonnegative(),
		enabled: z.boolean(),
		keepRecentTokens: z.number().int().nonnegative(),
	}),
	/** Cross-day handoff baseline for this session; `null` when it carries none. */
	baseline: sessionBaselineSchema.nullable().optional(),
	/**
	 * Durable summary text at the head of the active context, or `null` when there is none. Read
	 * straight from the conversation host, so it also covers a manual reset-with-handoff.
	 */
	baselineSummary: z.string().nullable(),
	categories: z.object({
		memoriesTokens: z.number().int().nonnegative(),
		messagesTokens: z.number().int().nonnegative(),
		otherSystemTokens: z.number().int().nonnegative(),
		personaTokens: z.number().int().nonnegative(),
		policyTokens: z.number().int().nonnegative(),
		toolsTokens: z.number().int().nonnegative(),
		/** Ephemeral per-request turn context other than recalled memories. */
		turnContextTokens: z.number().int().nonnegative(),
	}),
	compacted: z.boolean(),
	contextWindow: z.number().int().nonnegative(),
	deferredToolsTokens: z.number().int().nonnegative(),
	freeSpaceTokens: z.number().int().nonnegative(),
	measuredUsageTokens: z.number().int().nonnegative().nullable(),
	memories: z.object({
		enabled: z.boolean(),
		items: z.array(sessionContextMemoryItemSchema),
		recentCount: z.number().int().nonnegative(),
		warmTopics: z.array(z.string()),
	}),
	messageCount: z.number().int().nonnegative(),
	model: z.object({
		modelId: z.string(),
		providerId: z.string(),
	}),
	personaName: z.string().nullable(),
	sections: z.array(sessionContextSectionSchema),
	tokenSource: z.enum(["usage", "estimated"]),
	tools: z.array(sessionContextToolSchema),
	usedPercent: z.number().nonnegative(),
	usedTokens: z.number().int().nonnegative(),
});
export type SessionContextStats = z.infer<typeof sessionContextStatsSchema>;
