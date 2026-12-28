import { isPlainObject } from "es-toolkit";
import type { MessagePart } from "@tsukaima/contracts";
import {
	MEDIA_USAGE_RECORDER_BINDING,
	type PluginContext,
	type PluginExternalJobPollVerdict,
	type PluginMediaRecord,
	type PluginMediaUsagePort,
	type PluginTask,
	type PluginTaskExecutionResult,
	type PluginVideoJobStatus,
} from "@tsukaima/sdk";
import { DEFAULT_MAX_WAIT_MS, DEFAULT_POLL_AFTER_MS, MIN_POLL_AFTER_MS } from "./config.ts";

export const AUDIT_SUBMITTED = "media.generate_video.submitted";
export const AUDIT_COMPLETED = "media.generate_video.completed";
export const AUDIT_FAILED = "media.generate_video.failed";

export interface VideoPollTaskPayload {
	readonly conversationId: string;
	readonly jobId: string;
	readonly maxWaitMs: number;
	readonly modelId: string;
	readonly pollAfterMs: number;
	readonly prompt: string;
	readonly providerId: string;
	readonly sendToChat: boolean;
	readonly startedAtMs: number;
}

export function parseVideoPollPayload(raw: unknown): VideoPollTaskPayload | undefined {
	if (!isPlainObject(raw)) return undefined;
	if (
		typeof raw.conversationId !== "string" ||
		typeof raw.jobId !== "string" ||
		typeof raw.modelId !== "string" ||
		typeof raw.providerId !== "string" ||
		typeof raw.prompt !== "string"
	) {
		return undefined;
	}
	return {
		conversationId: raw.conversationId,
		jobId: raw.jobId,
		maxWaitMs: typeof raw.maxWaitMs === "number" ? raw.maxWaitMs : DEFAULT_MAX_WAIT_MS,
		modelId: raw.modelId,
		pollAfterMs: typeof raw.pollAfterMs === "number" ? raw.pollAfterMs : DEFAULT_POLL_AFTER_MS,
		prompt: raw.prompt,
		providerId: raw.providerId,
		sendToChat: raw.sendToChat !== false,
		startedAtMs: typeof raw.startedAtMs === "number" ? raw.startedAtMs : Date.now(),
	};
}

async function storeAndDeliverVideo(
	context: PluginContext,
	payload: VideoPollTaskPayload,
	status: Extract<PluginVideoJobStatus, { readonly status: "succeeded" }>,
	targetId: string,
	targetKind: "agent-task" | "plugin-task",
): Promise<{
	readonly delivered: boolean;
	readonly mediaId: string;
	readonly outcome: Record<string, unknown>;
}> {
	const media = context.media;
	if (media === undefined) throw new Error("Media access is unavailable");
	const metadata = {
		jobId: payload.jobId,
		modelId: payload.modelId,
		prompt: payload.prompt,
		providerId: payload.providerId,
	};
	const dimensions = {
		...(status.video.durationMs === undefined ? {} : { durationMs: status.video.durationMs }),
		...(status.video.height === undefined ? {} : { height: status.video.height }),
		...(status.video.width === undefined ? {} : { width: status.video.width }),
	};
	const origin = {
		...(payload.conversationId.length === 0 ? {} : { conversationId: payload.conversationId }),
		model: payload.modelId,
		origin: "generated" as const,
		parameters: {
			...dimensions,
			jobId: payload.jobId,
		},
		prompt: payload.prompt,
		provider: payload.providerId,
	};
	let stored: PluginMediaRecord;
	if (status.video.bytes !== undefined) {
		stored = await media.store({
			bytes: status.video.bytes,
			...dimensions,
			kind: "video",
			metadata,
			mimeType: status.video.mimeType,
			origin,
			source: "generated",
		});
	} else if (status.video.url !== undefined && media.storeFromUrl !== undefined) {
		stored = await media.storeFromUrl(status.video.url, {
			...dimensions,
			kind: "video",
			metadata,
			mimeType: status.video.mimeType,
			origin,
			source: "generated",
		});
	} else {
		throw new Error("Completed video result had neither bytes nor url");
	}

	context.dependencies?.get<PluginMediaUsagePort>(MEDIA_USAGE_RECORDER_BINDING)?.record({
		capability: "video.generate",
		count: 1,
		modelId: payload.modelId,
		providerId: payload.providerId,
	});

	let delivered = false;
	if (payload.sendToChat && payload.conversationId.length > 0 && context.outbound !== undefined) {
		const part: MessagePart = {
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sha256: stored.sha256,
			sizeBytes: stored.sizeBytes,
			type: "video",
			...(stored.durationMs === null ? {} : { durationMs: stored.durationMs }),
			...(stored.height === null ? {} : { height: stored.height }),
			...(stored.width === null ? {} : { width: stored.width }),
		};
		await context.outbound.sendToConversation({
			conversationId: payload.conversationId,
			parts: [part],
		});
		delivered = true;
	}

	await context.audit?.record({
		action: AUDIT_COMPLETED,
		actorId: payload.conversationId,
		actorKind: "system",
		payload: {
			delivered,
			jobId: payload.jobId,
			mediaId: stored.id,
			modelId: payload.modelId,
			providerId: payload.providerId,
		},
		result: "ok",
		targetId,
		targetKind,
	});
	context.logger.info("video generation completed", {
		conversationId: payload.conversationId,
		delivered,
		jobId: payload.jobId,
		mediaId: stored.id,
		taskId: targetId,
	});

	return {
		delivered,
		mediaId: stored.id,
		outcome: {
			delivered,
			jobId: payload.jobId,
			mediaId: stored.id,
			status: "succeeded",
		},
	};
}

/** One durable poll of an in-flight provider job for `PluginTaskService` fallback. */
export async function pollVideoPluginTask(
	context: PluginContext,
	task: PluginTask,
): Promise<PluginTaskExecutionResult> {
	const payload = parseVideoPollPayload(task.payload);
	if (payload === undefined) {
		return { logs: ["invalid video task payload"], outcome: { status: "failed" }, stop: true };
	}
	if (Date.now() - payload.startedAtMs > payload.maxWaitMs) {
		await context.audit?.record({
			action: AUDIT_FAILED,
			actorId: payload.conversationId,
			actorKind: "system",
			payload: { jobId: payload.jobId, reason: "timeout" },
			reason: "Video generation timed out",
			result: "failed",
			targetId: task.id,
			targetKind: "plugin-task",
		});
		return {
			logs: ["video generation timed out"],
			outcome: { error: "Video generation timed out", status: "failed" },
			stop: true,
		};
	}

	const status = await context.models.pollVideoJob({
		jobId: payload.jobId,
		modelId: payload.modelId,
		providerId: payload.providerId,
	});

	if (status.status !== "succeeded") {
		if (status.status === "failed") {
			if (status.retryable === true) throw new Error(status.error);
			await context.audit?.record({
				action: AUDIT_FAILED,
				actorId: payload.conversationId,
				actorKind: "system",
				payload: { error: status.error, jobId: payload.jobId },
				reason: status.error,
				result: "failed",
				targetId: task.id,
				targetKind: "plugin-task",
			});
			return {
				logs: [`failed: ${status.error}`],
				outcome: { error: status.error, status: "failed" },
				stop: true,
			};
		}
		const delayMs = Math.max(MIN_POLL_AFTER_MS, status.pollAfterMs ?? payload.pollAfterMs);
		return {
			logs: [`status=${status.status}`],
			nextRunAtMs: Date.now() + delayMs,
			outcome: {
				...(status.progress === undefined ? {} : { progress: status.progress }),
				status: status.status,
			},
		};
	}

	const stored = await storeAndDeliverVideo(context, payload, status, task.id, "plugin-task");
	return {
		logs: [`stored mediaId=${stored.mediaId} delivered=${String(stored.delivered)}`],
		outcome: stored.outcome,
		stop: true,
	};
}

/** One poll step for `AgentTaskManager` / `ExternalJobPollDriver`. */
export async function pollExternalVideoJob(
	context: PluginContext,
	externalTaskId: string,
	meta: Record<string, unknown>,
	_signal: AbortSignal,
): Promise<PluginExternalJobPollVerdict> {
	const payload = parseVideoPollPayload(meta);
	if (payload === undefined) {
		return { code: "invalid_payload", message: "Invalid video task metadata", status: "failed" };
	}
	const status = await context.models.pollVideoJob({
		jobId: externalTaskId,
		modelId: payload.modelId,
		providerId: payload.providerId,
	});
	if (status.status === "failed") {
		if (status.retryable === true) throw new Error(status.error);
		await context.audit?.record({
			action: AUDIT_FAILED,
			actorId: payload.conversationId,
			actorKind: "system",
			payload: { error: status.error, jobId: payload.jobId },
			reason: status.error,
			result: "failed",
			targetId: externalTaskId,
			targetKind: "agent-task",
		});
		return {
			code: "video_generation_failed",
			message: status.error,
			retryable: false,
			status: "failed",
		};
	}
	if (status.status !== "succeeded") {
		const delayMs = Math.max(MIN_POLL_AFTER_MS, status.pollAfterMs ?? payload.pollAfterMs);
		return {
			...(status.progress === undefined ? {} : { current: status.progress, total: 100 }),
			message: `status=${status.status}`,
			nextPollMs: delayMs,
			status: "running",
		};
	}
	const stored = await storeAndDeliverVideo(context, payload, status, externalTaskId, "agent-task");
	return {
		output: [{ text: JSON.stringify(stored.outcome), type: "text" }],
		outputMediaIds: [stored.mediaId],
		status: "completed",
		summary: stored.outcome,
	};
}
