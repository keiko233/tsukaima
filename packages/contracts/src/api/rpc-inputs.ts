import { z } from "zod";
import { messagePartSchema } from "../base.ts";
import { modelSelectionSchema, thinkingLevelSchema } from "../policy.ts";
import { modelRefSchema } from "./diagnostics-and-settings.ts";
import { logLevelSchema, messageDeliveryModeSchema } from "./messages.ts";
import { restartModeSchema } from "./runtime-and-repo.ts";
import { workspaceKindSchema, workspaceTodoStatusSchema } from "./workspaces.ts";

// ─── Input schemas ───────────────────────────────────────────────────────────

/**
 * Reverse cursor page of a session transcript. Without `cursor` the newest page is returned;
 * with `cursor` the page immediately older than that cursor is returned.
 */
export const sessionsMessagesInputSchema = z.object({
	cursor: z.string().min(1).optional(),
	limit: z.number().int().positive().max(200).optional(),
	sessionId: z.string().min(1),
});

/** Look up the single transcript row a live event refers to. */
export const sessionsMessageInputSchema = z
	.object({
		durableEntryId: z.string().min(1).optional(),
		messageId: z.string().min(1).optional(),
		sessionId: z.string().min(1),
	})
	.refine((input) => (input.messageId === undefined) !== (input.durableEntryId === undefined), {
		message: "Provide exactly one of messageId or durableEntryId",
	});

/** Which assistant turn to expand. Name the run segment, its run, or its durable entry. */
export const runStepsInputSchema = z
	.object({
		/** `messages.durableEntryId` of the assistant answer. */
		entryId: z.string().min(1).optional(),
		/** `conversation_runs.id`; expands the newest segment of that run. */
		runId: z.string().min(1).optional(),
		/** `conversation_run_segments.id`. */
		runSegmentId: z.string().min(1).optional(),
		sessionId: z.string().min(1),
	})
	.refine(
		(input) =>
			input.entryId !== undefined || input.runId !== undefined || input.runSegmentId !== undefined,
		{ message: "Provide at least one of entryId, runId, or runSegmentId" },
	);

export const chatsCreateLocalInputSchema = z.object({
	sessionTitle: z.string().trim().min(1).max(120),
	title: z.string().trim().min(1).max(120),
});

export const chatsListInputSchema = z
	.object({ status: z.enum(["active", "archived", "all"]).optional() })
	.optional();

export const diagnosticsLogsInputSchema = z
	.object({
		afterId: z.number().int().nonnegative().optional(),
		level: logLevelSchema.optional(),
		limit: z.number().int().positive().max(10_000).optional(),
	})
	.optional();

export const groupsGetInputSchema = z.object({ groupId: z.string().min(1) });

export const modelPoliciesSetInputSchema = z.object({
	capability: z.string().min(1),
	fallbacks: z.array(modelRefSchema).optional(),
	maxOutputTokens: z.number().int().positive().optional(),
	primaryModel: z.string().min(1),
	primaryProvider: z.string().min(1),
	thinking: z.enum(["off", "low", "medium", "high"]).optional(),
});

export const modelPoliciesDeleteInputSchema = z.object({
	capability: z.string().min(1),
});

export const requestsGetInputSchema = z.object({ requestId: z.string().min(1) });

export const requestsListInputSchema = z
	.object({ status: z.enum(["all", "pending", "processed"]).optional() })
	.optional();

export const requestsRespondInputSchema = z.object({
	action: z.enum(["approve", "reject"]),
	reason: z.string().trim().max(300).optional(),
	requestId: z.string().min(1),
});

export const sessionsCompactInputSchema = z.object({
	instructions: z.string().trim().max(2_000).optional(),
	sessionId: z.string().min(1),
});

export const sessionsResetContextInputSchema = z.object({
	handoff: z.string().trim().max(4_000).optional(),
	sessionId: z.string().min(1),
});

export const sessionsCreateInputSchema = z.object({
	chatObjectId: z.string().min(1),
	title: z.string().trim().min(1).max(120),
});

export const sessionsSendInputSchema = z.object({
	/**
	 * `steer` continues the running turn at its next safe step, `interrupt` cancels the current
	 * generation, and `follow-up` runs after the current turn settles.
	 */
	mode: messageDeliveryModeSchema.optional(),
	parts: z.array(messagePartSchema).max(16).optional(),
	references: z
		.array(
			z.object({
				messageId: z.string().min(1).optional(),
				sessionId: z.string().min(1),
			}),
		)
		.max(10)
		.optional(),
	sessionId: z.string().min(1),
	target: z.enum(["channel", "tsukaima"]),
	text: z.string().trim().min(1).max(8_000),
});

export const workspaceCreateInputSchema = z.object({
	baseRef: z.string().trim().min(1).max(200).optional(),
	goal: z.string().trim().min(1).max(8_000).optional(),
	/** Explicit model for this workspace; unset inherits the workspace default. */
	model: modelSelectionSchema.optional(),
	parentSessionId: z.string().min(1).optional(),
	/**
	 * Session labels. Hygiene run tags include a UUID run id, so keep a bounded-but-useful length
	 * rather than clipping the host identity out of the tag.
	 */
	tags: z.array(z.string().trim().min(1).max(128)).max(12).optional(),
	thinking: thinkingLevelSchema.optional(),
	workspaceKind: workspaceKindSchema.optional().default("coding"),
});

export const workspaceUpdateInputSchema = z.object({
	sessionId: z.string().min(1),
	tags: z.array(z.string().trim().min(1).max(128)).max(12).optional(),
	title: z.string().trim().min(1).max(120).optional(),
});

export const workspaceTodosInputSchema = z.object({ sessionId: z.string().min(1) });

export const workspaceTodoWriteInputSchema = z.object({
	items: z
		.array(
			z.object({
				content: z.string().trim().min(1).max(500),
				status: workspaceTodoStatusSchema.optional(),
			}),
		)
		.max(50),
	sessionId: z.string().min(1),
});

export const sessionsSearchInputSchema = z.object({
	limit: z.number().int().min(1).max(25).optional(),
	query: z.string().trim().max(200).optional(),
});

export const sessionsSearchOutputSchema = z.array(
	z.object({
		channelId: z.string().nullable().optional(),
		chatId: z.string(),
		chatTitle: z.string(),
		id: z.string(),
		kind: z.string(),
		platformConversationId: z.string().nullable().optional(),
		title: z.string(),
		updatedAt: z.string(),
	}),
);

export const workspaceGetInputSchema = z.object({ sessionId: z.string().min(1) });

export const workspaceListInputSchema = z
	.object({ includeArchived: z.boolean().optional() })
	.optional();

export const runtimeScheduleRestartInputSchema = z.object({
	delaySeconds: z.number().int().min(1).max(86_400).optional(),
	mode: restartModeSchema.optional(),
	reason: z.string().trim().min(1).max(500).optional(),
});

export const upgradeStartInputSchema = z
	.object({
		/** Restart as soon as a fast-forward upgrade has been merged. */
		autoFinalize: z.boolean().optional(),
		/** Override the tracked upstream remote; defaults to `origin`. */
		remote: z.string().trim().min(1).max(64).optional(),
	})
	.optional();

export const upgradeFinalizeInputSchema = z
	.object({
		/** Defaults to the newest upgrade that is waiting for finalization. */
		upgradeId: z.string().min(1).optional(),
	})
	.optional();

export const sessionsUpdateInputSchema = z.object({
	sessionId: z.string().min(1),
	status: z.enum(["active", "archived"]).optional(),
	title: z.string().trim().min(1).max(120).optional(),
});

export const usersGetInputSchema = z.object({ userId: z.string().min(1) });

export const sessionsCompactOutputSchema = z.object({
	compacted: z.boolean(),
	entryId: z.string().nullable(),
	submissionId: z.string().nullable(),
});
export type SessionsCompactResult = z.infer<typeof sessionsCompactOutputSchema>;

export const sessionsAbortOutputSchema = z.object({
	cancelledPendingOutput: z.boolean(),
	ok: z.literal(true),
});
export type SessionsAbortResult = z.infer<typeof sessionsAbortOutputSchema>;

export const sessionsDeleteOutputSchema = z.object({
	chatDeleted: z.boolean(),
	ok: z.literal(true),
	promotedReceivingSessionId: z.string().nullable(),
});
export type SessionsDeleteResult = z.infer<typeof sessionsDeleteOutputSchema>;

// ─── Auth ────────────────────────────────────────────────────────────────────

export const authStatusOutputSchema = z.object({
	authenticated: z.boolean(),
	configured: z.boolean(),
	username: z.string().optional(),
});
export type AuthStatus = z.infer<typeof authStatusOutputSchema>;
