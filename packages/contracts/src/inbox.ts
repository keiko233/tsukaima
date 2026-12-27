import { z } from "zod";
import { agentTaskInputRequestSchema, agentTaskSideEffectSchema } from "./agent-tasks.ts";
import { requestRowSchema } from "./api/entities.ts";
import { memoryRowSchema } from "./api/memories-and-snapshots.ts";
import { upgradeRecordSchema } from "./api/runtime-and-repo.ts";
import { goalRecordSchema } from "./goals.ts";
import { realtimeToolCallSchema } from "./realtime-copilot.ts";

export const INBOX_SOURCES = ["task", "voice", "goal", "request", "memory", "upgrade"] as const;
export const inboxSourceSchema = z.enum(INBOX_SOURCES);
export type InboxSource = z.infer<typeof inboxSourceSchema>;

export const INBOX_KINDS = ["approval", "request", "review"] as const;
export const inboxKindSchema = z.enum(INBOX_KINDS);
export type InboxKind = z.infer<typeof inboxKindSchema>;

export const INBOX_SURFACES = ["chat", "workspace", "goal", "maintenance"] as const;
export const inboxSurfaceSchema = z.enum(INBOX_SURFACES);
export type InboxSurface = z.infer<typeof inboxSurfaceSchema>;

export const inboxContextSchema = z.object({
	chatTitle: z.string().nullable(),
	sessionId: z.string().nullable(),
	sessionTitle: z.string().nullable(),
	surface: inboxSurfaceSchema.nullable(),
});
export type InboxContext = z.infer<typeof inboxContextSchema>;

const inboxItemBaseShape = {
	blocking: z.boolean(),
	context: inboxContextSchema,
	expiresAt: z.string().nullable(),
	id: z.string().min(1),
	kind: inboxKindSchema,
	since: z.string(),
};

export const inboxTaskItemSchema = z.object({
	...inboxItemBaseShape,
	argsSummary: z.record(z.string(), z.unknown()),
	inputRequest: agentTaskInputRequestSchema,
	originRunId: z.string().nullable(),
	ownerSessionId: z.string().min(1),
	resumable: z.boolean(),
	sideEffect: agentTaskSideEffectSchema,
	source: z.literal("task"),
	taskId: z.string().min(1),
	toolName: z.string().min(1),
});
export type InboxTaskItem = z.infer<typeof inboxTaskItemSchema>;

export const inboxVoiceItemSchema = z.object({
	...inboxItemBaseShape,
	approvalId: z.string().min(1),
	call: realtimeToolCallSchema,
	realtimeSessionId: z.string().min(1),
	source: z.literal("voice"),
});
export type InboxVoiceItem = z.infer<typeof inboxVoiceItemSchema>;

export const inboxGoalItemSchema = z.object({
	...inboxItemBaseShape,
	goal: goalRecordSchema,
	source: z.literal("goal"),
});
export type InboxGoalItem = z.infer<typeof inboxGoalItemSchema>;

export const inboxRequestItemSchema = z.object({
	...inboxItemBaseShape,
	channelConnected: z.boolean(),
	request: requestRowSchema,
	source: z.literal("request"),
});
export type InboxRequestItem = z.infer<typeof inboxRequestItemSchema>;

export const INBOX_MEMORY_LIST_CAP = 100;

export const inboxMemoryItemSchema = z.object({
	...inboxItemBaseShape,
	memories: z.array(memoryRowSchema).max(INBOX_MEMORY_LIST_CAP),
	source: z.literal("memory"),
	total: z.number().int().nonnegative(),
});
export type InboxMemoryItem = z.infer<typeof inboxMemoryItemSchema>;

export const inboxUpgradeItemSchema = z.object({
	...inboxItemBaseShape,
	source: z.literal("upgrade"),
	upgrade: upgradeRecordSchema,
});
export type InboxUpgradeItem = z.infer<typeof inboxUpgradeItemSchema>;

export const inboxItemSchema = z.discriminatedUnion("source", [
	inboxTaskItemSchema,
	inboxVoiceItemSchema,
	inboxGoalItemSchema,
	inboxRequestItemSchema,
	inboxMemoryItemSchema,
	inboxUpgradeItemSchema,
]);
export type InboxItem = z.infer<typeof inboxItemSchema>;

export const INBOX_HANDLED_OUTCOMES = [
	"allowed",
	"denied",
	"answered",
	"approved",
	"rejected",
] as const;
export const inboxHandledOutcomeSchema = z.enum(INBOX_HANDLED_OUTCOMES);
export type InboxHandledOutcome = z.infer<typeof inboxHandledOutcomeSchema>;

export const inboxHandledSchema = z.object({
	context: inboxContextSchema,
	handledAt: z.string(),
	id: z.string().min(1),
	outcome: inboxHandledOutcomeSchema,
	source: inboxSourceSchema,
	subject: z.string(),
});
export type InboxHandled = z.infer<typeof inboxHandledSchema>;

export const INBOX_HANDLED_LIMIT = 50;
export const INBOX_HANDLED_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export const inboxListInputSchema = z
	.object({
		handledSince: z.string().datetime({ offset: true }).optional(),
	})
	.strict()
	.optional();
export type InboxListInput = z.infer<typeof inboxListInputSchema>;

export const inboxListOutputSchema = z.object({
	failedSources: z.array(inboxSourceSchema),
	handled: z.array(inboxHandledSchema).max(INBOX_HANDLED_LIMIT),
	items: z.array(inboxItemSchema),
});
export type InboxListOutput = z.infer<typeof inboxListOutputSchema>;
