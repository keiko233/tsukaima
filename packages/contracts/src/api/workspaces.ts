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

export const workspaceProposalStateSchema = z.enum([
	"approved",
	"cancelled",
	"deployed",
	"deploying",
	"draft",
	"failed",
	"pending_approval",
	"rejected",
	"rolled_back",
]);
export type WorkspaceProposalState = z.infer<typeof workspaceProposalStateSchema>;

export const workspaceListProposalSchema = z.object({
	id: z.string(),
	requiresRestart: z.boolean(),
	state: workspaceProposalStateSchema,
});
export type WorkspaceListProposal = z.infer<typeof workspaceListProposalSchema>;

export const workspaceSummarySchema = z.object({
	baseRef: z.string(),
	chatObjectId: z.string(),
	createdAt: z.string(),
	goal: z.string().nullable(),
	id: z.string(),
	latestMessage: messageSummarySchema.nullable(),
	parentSessionId: z.string().nullable(),
	proposal: workspaceListProposalSchema.optional(),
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
	baseMoved: z.boolean().optional(),
	changedFiles: z.array(z.string()),
	diffChecksum: z.string().optional(),
	id: z.string(),
	requiresRestart: z.boolean(),
	sourceRevision: z.string().optional(),
	status: z.string(),
	title: z.string(),
});
export type WorkspaceProposalSummary = z.infer<typeof workspaceProposalSummarySchema>;

export const workspaceProposalRecordSchema = z.object({
	baseUpdatedFrom: z.string().optional(),
	baseUpdatedTo: z.string().optional(),
	changedFiles: z.array(z.string()),
	createdAtMs: z.number().int(),
	diffChecksum: z.string(),
	id: z.string(),
	requiresRestart: z.boolean(),
	sessionId: z.string().nullable(),
	sourceRevision: z.string(),
	status: workspaceProposalStateSchema,
	taskId: z.string(),
	title: z.string(),
	updatedAtMs: z.number().int(),
});
export type WorkspaceProposalRecord = z.infer<typeof workspaceProposalRecordSchema>;

export const workspaceProposalSubmitInputSchema = z.object({
	motivation: z.string().trim().max(4_000).optional(),
	riskAssessment: z.string().trim().max(4_000).optional(),
	rollbackNotes: z.string().trim().max(4_000).optional(),
	sessionId: z.string().min(1),
	title: z.string().trim().min(1).max(200).optional(),
});

export const workspaceProposalReviewInputSchema = z.object({
	decision: z.enum(["approve", "reject"]),
	expectedDiffChecksum: z.string().min(1).max(128).optional(),
	expectedSourceRevision: z.string().min(1).max(64).optional(),
	note: z.string().trim().max(2_000).optional(),
	proposalId: z.string().min(1),
});

export const workspaceProposalMergeInputSchema = z.object({
	expectedDiffChecksum: z.string().min(1).max(128).optional(),
	expectedSourceRevision: z.string().min(1).max(64).optional(),
	proposalId: z.string().min(1),
});

export const workspaceProposalMergeOutputSchema = z.object({
	baseBranch: z.string(),
	mergedCommit: z.string(),
	proposal: workspaceProposalRecordSchema,
});
export type WorkspaceProposalMergeOutput = z.infer<typeof workspaceProposalMergeOutputSchema>;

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
	/** True when the live repository HEAD is not yet an ancestor of the workspace branch/head. */
	baseMoved: z.boolean().optional(),
	proposals: z.array(workspaceProposalSummarySchema),
	references: z.array(workspaceReferenceSchema),
	session: sessionDetailSchema,
	/** Resolved merge-target branch name for coding workspaces; `null` when detached/unavailable (never `"HEAD"`). */
	targetBranch: z.string().nullable().optional(),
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
