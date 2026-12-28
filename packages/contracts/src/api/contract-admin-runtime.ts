import { oc } from "@orpc/contract";
import { z } from "zod";
import {
	scheduleCancelInputSchema,
	scheduleCreateInputSchema,
	scheduleDetailSchema,
	scheduleGetInputSchema,
	scheduleIdInputSchema,
	scheduleListInputSchema,
	scheduleListOutputSchema,
	scheduleOccurrenceSchema,
	scheduleOccurrencesInputSchema,
	scheduleOccurrencesOutputSchema,
	schedulePreviewInputSchema,
	schedulePreviewOutputSchema,
	scheduleSummaryInputSchema,
	scheduleSummaryOutputSchema,
	scheduleSummarySchema,
	scheduleUpdateInputSchema,
} from "../schedules.ts";
import {
	toolCompressionResetInputSchema,
	toolCompressionSaveInputSchema,
	toolCompressionSettingsPatchSchema,
	toolCompressionSpawnInputSchema,
	toolCompressionSpawnOutputSchema,
	toolCompressionStateSchema,
	toolCompressionToggleInputSchema,
} from "../tools.ts";
import { runtimeSettingsPatchSchema, settingsViewSchema } from "./diagnostics-and-settings.ts";
import {
	requestRowSchema,
	userDetailSchema,
	userSummarySchema,
	usersUpdateInputSchema,
} from "./entities.ts";
import { createLocalChatOutputSchema } from "./internal.ts";
import { runStepsSchema } from "./live-runs.ts";
import { messagePageSchema, messageSummarySchema } from "./messages.ts";
import {
	requestsGetInputSchema,
	requestsListInputSchema,
	requestsRespondInputSchema,
	runStepsInputSchema,
	runtimeScheduleRestartInputSchema,
	sessionsAbortOutputSchema,
	sessionsCompactInputSchema,
	sessionsCompactOutputSchema,
	sessionsCreateInputSchema,
	sessionsDeleteOutputSchema,
	sessionsMessageInputSchema,
	sessionsMessagesInputSchema,
	sessionsResetContextInputSchema,
	sessionsSearchInputSchema,
	sessionsSearchOutputSchema,
	sessionsSendInputSchema,
	sessionsUpdateInputSchema,
	upgradeFinalizeInputSchema,
	upgradeStartInputSchema,
	usersGetInputSchema,
	workspaceCreateInputSchema,
	workspaceGetInputSchema,
	workspaceListInputSchema,
	workspaceTodosInputSchema,
	workspaceUpdateInputSchema,
} from "./rpc-inputs.ts";
import {
	gitIdentitySchema,
	repositoryPushInputSchema,
	repositoryRemoteInputSchema,
	repositoryStatusSchema,
	restartStatusSchema,
	upgradeCheckSchema,
	upgradeFinalizeOutputSchema,
	upgradeRecordSchema,
	upgradeStartOutputSchema,
} from "./runtime-and-repo.ts";
import {
	sessionQueueActionInputSchema,
	sessionQueueCancelOutputSchema,
	sessionQueueListInputSchema,
	sessionQueueListOutputSchema,
	sessionQueuePromoteOutputSchema,
} from "./session-queue.ts";
import {
	sessionContextStatsSchema,
	sessionDetailSchema,
	workspaceDetailSchema,
	workspaceProposalMergeInputSchema,
	workspaceProposalMergeOutputSchema,
	workspaceProposalRecordSchema,
	workspaceProposalReviewInputSchema,
	workspaceProposalSubmitInputSchema,
	workspaceSummarySchema,
	workspaceTodoSchema,
} from "./workspaces.ts";

const sessionIdInputSchema = z.object({ sessionId: z.string().min(1) });

const workspaceGitInputSchema = workspaceGetInputSchema.extend({
	path: z.string().min(1).max(4096).optional(),
	proposalId: z.string().min(1).optional(),
});

const workspaceGitFileSchema = z.object({
	additions: z.number().int().nonnegative().optional(),
	deletions: z.number().int().nonnegative().optional(),
	path: z.string(),
	status: z.string(),
});

const workspaceGitOutputSchema = z.object({
	baseCommit: z.string().optional(),
	diffChecksum: z.string().optional(),
	file: z
		.object({ code: z.string().nullable(), diff: z.string(), truncated: z.boolean() })
		.nullable(),
	files: z.array(workspaceGitFileSchema),
	proposalId: z.string().optional(),
	sourceRevision: z.string().optional(),
	targetBranch: z.string().nullable().optional(),
	totals: z
		.object({
			additions: z.number().int().nonnegative(),
			deletions: z.number().int().nonnegative(),
			files: z.number().int().nonnegative(),
		})
		.optional(),
	truncated: z.boolean(),
});

const createSessionOutputSchema = z.object({ id: z.string() });
const okSchema = z.object({ ok: z.literal(true) });

export const adminRuntimeContract = {
	requests: {
		get: oc.input(requestsGetInputSchema).output(requestRowSchema.nullable()),
		list: oc.input(requestsListInputSchema).output(z.array(requestRowSchema)),
		respond: oc.input(requestsRespondInputSchema).output(requestRowSchema).meta({ audit: true }),
	},
	schedules: {
		cancel: oc.input(scheduleCancelInputSchema).output(scheduleSummarySchema).meta({ audit: true }),
		create: oc.input(scheduleCreateInputSchema).output(scheduleDetailSchema).meta({ audit: true }),
		get: oc.input(scheduleGetInputSchema).output(scheduleDetailSchema.nullable()),
		list: oc.input(scheduleListInputSchema).output(scheduleListOutputSchema),
		occurrences: oc.input(scheduleOccurrencesInputSchema).output(scheduleOccurrencesOutputSchema),
		pause: oc.input(scheduleIdInputSchema).output(scheduleSummarySchema).meta({ audit: true }),
		preview: oc.input(schedulePreviewInputSchema).output(schedulePreviewOutputSchema),
		resume: oc.input(scheduleIdInputSchema).output(scheduleSummarySchema).meta({ audit: true }),
		runNow: oc.input(scheduleIdInputSchema).output(scheduleOccurrenceSchema).meta({ audit: true }),
		summary: oc.input(scheduleSummaryInputSchema).output(scheduleSummaryOutputSchema),
		update: oc.input(scheduleUpdateInputSchema).output(scheduleDetailSchema).meta({ audit: true }),
	},
	sessions: {
		abort: oc.input(sessionIdInputSchema).output(sessionsAbortOutputSchema).meta({ audit: true }),
		compact: oc
			.input(sessionsCompactInputSchema)
			.output(sessionsCompactOutputSchema)
			.meta({ audit: true }),
		contextStats: oc.input(sessionIdInputSchema).output(sessionContextStatsSchema.nullable()),
		create: oc
			.input(sessionsCreateInputSchema)
			.output(createSessionOutputSchema)
			.meta({ audit: true }),
		delete: oc.input(sessionIdInputSchema).output(sessionsDeleteOutputSchema).meta({ audit: true }),
		get: oc.input(sessionIdInputSchema).output(sessionDetailSchema.nullable()),
		message: oc.input(sessionsMessageInputSchema).output(messageSummarySchema.nullable()),
		messages: oc.input(sessionsMessagesInputSchema).output(messagePageSchema),
		queue: {
			cancel: oc
				.input(sessionQueueActionInputSchema)
				.output(sessionQueueCancelOutputSchema)
				.meta({ audit: true }),
			list: oc.input(sessionQueueListInputSchema).output(sessionQueueListOutputSchema),
			promote: oc
				.input(sessionQueueActionInputSchema)
				.output(sessionQueuePromoteOutputSchema)
				.meta({ audit: true }),
		},
		resetContext: oc.input(sessionsResetContextInputSchema).output(okSchema).meta({ audit: true }),
		runSteps: oc.input(runStepsInputSchema).output(runStepsSchema),
		search: oc.input(sessionsSearchInputSchema).output(sessionsSearchOutputSchema),
		send: oc.input(sessionsSendInputSchema).output(messageSummarySchema).meta({ audit: true }),
		setReceiving: oc.input(sessionIdInputSchema).output(okSchema).meta({ audit: true }),
		update: oc.input(sessionsUpdateInputSchema).output(okSchema).meta({ audit: true }),
	},
	workspace: {
		create: oc
			.input(workspaceCreateInputSchema)
			.output(createLocalChatOutputSchema.extend({ taskId: z.string().nullable() }))
			.meta({ audit: true }),
		get: oc.input(workspaceGetInputSchema).output(workspaceDetailSchema.nullable()),
		git: oc.input(workspaceGitInputSchema).output(workspaceGitOutputSchema.nullable()),
		list: oc.input(workspaceListInputSchema).output(z.array(workspaceSummarySchema)),
		proposals: {
			merge: oc
				.input(workspaceProposalMergeInputSchema)
				.output(workspaceProposalMergeOutputSchema)
				.meta({ audit: true }),
			review: oc
				.input(workspaceProposalReviewInputSchema)
				.output(workspaceProposalRecordSchema)
				.meta({ audit: true }),
			submit: oc
				.input(workspaceProposalSubmitInputSchema)
				.output(workspaceProposalRecordSchema)
				.meta({ audit: true }),
		},
		todos: oc
			.input(workspaceTodosInputSchema)
			.output(z.array(workspaceTodoSchema))
			.meta({ audit: true }),
		update: oc
			.input(workspaceUpdateInputSchema)
			.output(workspaceSummarySchema)
			.meta({ audit: true }),
	},
	runtime: {
		cancelRestart: oc
			.output(z.object({ cancelled: z.boolean(), restart: restartStatusSchema.nullable() }))
			.meta({ audit: true }),
		restartStatus: oc.output(restartStatusSchema.nullable()),
		scheduleRestart: oc
			.input(runtimeScheduleRestartInputSchema)
			.output(restartStatusSchema)
			.meta({ audit: true }),
	},
	repository: {
		fetch: oc
			.input(repositoryRemoteInputSchema)
			.output(repositoryStatusSchema)
			.meta({ audit: true }),
		identity: oc.output(gitIdentitySchema),
		pull: oc
			.input(repositoryRemoteInputSchema)
			.output(repositoryStatusSchema)
			.meta({ audit: true }),
		push: oc.input(repositoryPushInputSchema).output(repositoryStatusSchema).meta({ audit: true }),
		status: oc.output(repositoryStatusSchema),
		updateIdentity: oc.input(gitIdentitySchema).output(gitIdentitySchema).meta({ audit: true }),
	},
	upgrade: {
		check: oc.input(upgradeStartInputSchema).output(upgradeCheckSchema),
		finalize: oc
			.input(upgradeFinalizeInputSchema)
			.output(upgradeFinalizeOutputSchema)
			.meta({ audit: true }),
		history: oc.output(z.array(upgradeRecordSchema)),
		start: oc.input(upgradeStartInputSchema).output(upgradeStartOutputSchema).meta({ audit: true }),
		status: oc.output(upgradeRecordSchema.nullable()),
	},
	settings: {
		get: oc.output(settingsViewSchema),
		update: oc.input(runtimeSettingsPatchSchema).output(settingsViewSchema).meta({ audit: true }),
	},
	tools: {
		checkUpdates: oc.output(toolCompressionStateSchema).meta({ audit: true }),
		list: oc.output(toolCompressionStateSchema),
		resetOverride: oc
			.input(toolCompressionResetInputSchema)
			.output(toolCompressionStateSchema)
			.meta({ audit: true }),
		saveOverride: oc
			.input(toolCompressionSaveInputSchema)
			.output(toolCompressionStateSchema)
			.meta({ audit: true }),
		spawnCompress: oc
			.input(toolCompressionSpawnInputSchema)
			.output(toolCompressionSpawnOutputSchema)
			.meta({ audit: true }),
		toggleOverride: oc
			.input(toolCompressionToggleInputSchema)
			.output(toolCompressionStateSchema)
			.meta({ audit: true }),
		updateSettings: oc
			.input(toolCompressionSettingsPatchSchema)
			.output(toolCompressionStateSchema)
			.meta({ audit: true }),
	},
	users: {
		get: oc.input(usersGetInputSchema).output(userDetailSchema.nullable()),
		list: oc.output(z.array(userSummarySchema)),
		update: oc.input(usersUpdateInputSchema).output(userDetailSchema).meta({ audit: true }),
	},
};
