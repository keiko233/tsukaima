import { z } from "zod";

export const agentLinkSurfaceSchema = z.enum([
	"chat",
	"workspace",
	"goal",
	"maintenance",
	"realtime",
]);
export type AgentLinkSurface = z.infer<typeof agentLinkSurfaceSchema>;

export const agentLinkStatusSchema = z.enum([
	"active",
	"paused_awaiting_user",
	"waiting_for_parent",
	"completed",
	"failed",
	"cancelled",
]);
export type AgentLinkStatus = z.infer<typeof agentLinkStatusSchema>;

export const agentSteerDirectionSchema = z.enum(["down", "up"]);
export type AgentSteerDirection = z.infer<typeof agentSteerDirectionSchema>;

export const agentSteerKindSchema = z.enum([
	"followup",
	"answer",
	"question",
	"blocker",
	"progress",
	"abort",
]);
export type AgentSteerKind = z.infer<typeof agentSteerKindSchema>;

export const agentSteerDeliveryStateSchema = z.enum([
	"queued",
	"delivered",
	"answered",
	"expired",
	"dropped",
]);
export type AgentSteerDeliveryState = z.infer<typeof agentSteerDeliveryStateSchema>;

export const authPrincipalSnapshotSchema = z.object({
	kind: z.enum(["im", "web", "scheduled", "workspace_completion", "goal_owner", "system"]),
	id: z.string().nullable(),
	isAdmin: z.boolean(),
	channelId: z.string().optional(),
	chatKind: z.enum(["private", "group", "webui", "workspace", "goal", "internal"]).optional(),
	platformConversationId: z.string().optional(),
	sessionId: z.string().optional(),
});
export type AuthPrincipalSnapshot = z.infer<typeof authPrincipalSnapshotSchema>;

export const authLineageEntrySnapshotSchema = z.object({
	agentId: z.string().min(1),
	profileId: z.string().min(1),
	surface: z.enum(["chat", "coding", "workspace", "goal", "maintenance", "sidechat", "realtime"]),
	depth: z.number().int().nonnegative(),
	spawnedAtMs: z.number().int().nonnegative(),
});
export type AuthLineageEntrySnapshot = z.infer<typeof authLineageEntrySnapshotSchema>;

export const authChainSnapshotSchema = z.object({
	version: z.literal(1),
	chainId: z.string().min(1),
	rootConversationId: z.string().min(1),
	principal: authPrincipalSnapshotSchema,
	surface: z.enum(["chat", "coding", "workspace", "goal", "maintenance", "sidechat", "realtime"]),
	effectiveCapabilities: z.array(z.string()),
	deniedCapabilities: z.array(z.string()),
	deniedTools: z.array(z.string()),
	inheritedHookIds: z.array(z.string()),
	lineage: z.array(authLineageEntrySnapshotSchema),
	tainted: z.boolean(),
	taintReason: z.string().optional(),
	expiresAtMs: z.number().int().nonnegative().optional(),
});
export type AuthChainSnapshot = z.infer<typeof authChainSnapshotSchema>;

export const agentLinkSchema = z.object({
	agentId: z.string().min(1),
	traceId: z.string().min(1),
	chainId: z.string().min(1),
	parentAgentId: z.string().nullable(),
	parentSessionId: z.string().nullable(),
	childSessionId: z.string().min(1),
	surface: agentLinkSurfaceSchema,
	workspaceKind: z.string().nullable(),
	runId: z.string().nullable(),
	status: agentLinkStatusSchema,
	authChainSnapshotJson: z.string().min(2),
	pendingQuestionSteerId: z.string().nullable(),
	createdAtMs: z.number().int().nonnegative(),
	updatedAtMs: z.number().int().nonnegative(),
	closedAtMs: z.number().int().nonnegative().nullable(),
});
export type AgentLinkRecord = z.infer<typeof agentLinkSchema>;

export const agentSteerSchema = z.object({
	id: z.string().min(1),
	traceId: z.string().min(1),
	chainId: z.string().min(1),
	fromAgentId: z.string().min(1),
	toAgentId: z.string().min(1),
	direction: agentSteerDirectionSchema,
	kind: agentSteerKindSchema,
	senderPrincipalId: z.string().nullable(),
	senderIsAdmin: z.boolean(),
	payloadJson: z.string().min(2),
	awaitReply: z.boolean(),
	replyToSteerId: z.string().nullable(),
	deliveryState: agentSteerDeliveryStateSchema,
	createdAtMs: z.number().int().nonnegative(),
	deliveredAtMs: z.number().int().nonnegative().nullable(),
	answeredAtMs: z.number().int().nonnegative().nullable(),
});
export type AgentSteerRecord = z.infer<typeof agentSteerSchema>;
