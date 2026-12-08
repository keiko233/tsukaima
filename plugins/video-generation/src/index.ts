import { fileURLToPath } from "node:url";
import { isPlainObject } from "es-toolkit";
import type { MessagePart } from "@tsukaima/contracts";
import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MODEL_CAPABILITIES,
	type PluginContext,
	type PluginLogger,
	type PluginMediaRecord,
	type PluginMediaUsagePort,
	type PluginModelInfo,
	type PluginRoutingPoliciesPort,
	type PluginRoutingPolicy,
	type PluginRoutingPolicyRef,
	type PluginTask,
	type PluginTaskExecutionResult,
	type PluginTool,
	type PluginVideoGenerateRequest,
	type PluginVideoJobHandle,
	type ToolInvocationContext,
	type ToolResult,
	type TsukaimaPlugin,
} from "@tsukaima/sdk";
import {
	applyPromptConstraints,
	DEFAULT_MAX_WAIT_MS,
	DEFAULT_POLL_AFTER_MS,
	MAX_POLL_ATTEMPTS,
	MIN_POLL_AFTER_MS,
	parseVideoGenerationConfig,
	providerMatchesMode,
	type VideoGenerationConfig,
} from "./config.ts";
import {
	VIDEO_GENERATION_MODEL_NAME,
	VIDEO_GENERATION_PLUGIN_ID,
	VIDEO_GENERATION_RPC_CANCEL_TASK,
	VIDEO_GENERATION_RPC_LIST_MODELS,
	VIDEO_GENERATION_RPC_LIST_TASKS,
	VIDEO_GENERATION_TOOL,
	VIDEO_JOB_STATUS_MODEL_NAME,
	VIDEO_JOB_STATUS_TOOL,
	VIDEO_POLL_TASK_KIND,
	videoGenerationManifest,
} from "./manifest.ts";

export {
	VIDEO_GENERATION_MODEL_NAME,
	VIDEO_GENERATION_PLUGIN_ID,
	VIDEO_GENERATION_RPC_CANCEL_TASK,
	VIDEO_GENERATION_RPC_LIST_MODELS,
	VIDEO_GENERATION_RPC_LIST_TASKS,
	VIDEO_GENERATION_RPC_PREFIX,
	VIDEO_GENERATION_TOOL,
	VIDEO_JOB_STATUS_MODEL_NAME,
	VIDEO_JOB_STATUS_TOOL,
	VIDEO_POLL_TASK_KIND,
	videoGenerationManifest,
} from "./manifest.ts";
export {
	applyPromptConstraints,
	DEFAULT_MAX_WAIT_MS,
	DEFAULT_POLL_AFTER_MS,
	DEFAULT_VIDEO_GENERATE_TOOL_DESCRIPTION,
	DEFAULT_VIDEO_STATUS_TOOL_DESCRIPTION,
	MAX_POLL_ATTEMPTS,
	MIN_MAX_WAIT_MS,
	MIN_POLL_AFTER_MS,
	VIDEO_GENERATION_MODES,
	isAcpProviderId,
	isApiProviderId,
	parseVideoGenerationConfig,
	providerMatchesMode,
	type VideoGenerationConfig,
	type VideoGenerationMode,
} from "./config.ts";

const AUDIT_SUBMITTED = "media.generate_video.submitted";
const AUDIT_COMPLETED = "media.generate_video.completed";
const AUDIT_FAILED = "media.generate_video.failed";
const VIDEO_CAPABILITIES = [
	MODEL_CAPABILITIES.videoGenerate,
	MODEL_CAPABILITIES.videoImageToVideo,
] as const;

interface VideoPollTaskPayload {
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

const text = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredString(input: Record<string, unknown>, key: string): string {
	const value = optionalString(input, key);
	if (value === undefined) throw new Error(`${key} is required`);
	return value;
}

function optionalInt(input: Record<string, unknown>, key: string): number | undefined {
	const value = input[key];
	return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function optionalStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
	const value = input[key];
	if (!Array.isArray(value)) return undefined;
	const items = value
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim());
	return items.length > 0 ? items : undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
	return isPlainObject(value) ? value : {};
}

async function readConfig(context: PluginContext): Promise<VideoGenerationConfig> {
	return parseVideoGenerationConfig(recordValue(await context.settings?.get()));
}

function toolsLogger(context: PluginContext): PluginLogger {
	return context.logger.child?.("tools") ?? context.logger;
}

function parsePayload(raw: unknown): VideoPollTaskPayload | undefined {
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

async function resolveReferenceImages(
	context: PluginContext,
	mediaIds: readonly string[] | undefined,
): Promise<readonly { readonly bytes: Uint8Array; readonly mimeType: string }[]> {
	if (mediaIds === undefined || mediaIds.length === 0) return [];
	const media = context.media;
	if (media === undefined) throw new Error("Media access is unavailable");
	const references: { readonly bytes: Uint8Array; readonly mimeType: string }[] = [];
	for (const mediaId of mediaIds) {
		const row = await media.findById(mediaId);
		if (row === undefined) throw new Error(`Reference media ${mediaId} was not found`);
		if (row.kind !== "image" && row.kind !== "sticker") {
			throw new Error(`Reference media ${mediaId} is not an image`);
		}
		references.push({ bytes: await media.readBytes(row.id), mimeType: row.mimeType });
	}
	return references;
}

/** Ordered candidate targets for one capability, filtered by the configured provider mode. */
function policyCandidates(
	policies: readonly PluginRoutingPolicy[],
	capability: string,
	config: VideoGenerationConfig,
): readonly PluginRoutingPolicyRef[] {
	const policy = policies.find((entry) => entry.capability === capability);
	if (policy === undefined) return [];
	return [policy.primary, ...(policy.fallbacks ?? [])].filter((candidate) =>
		providerMatchesMode(candidate.providerId, config.mode),
	);
}

async function submitWithPolicy(
	context: PluginContext,
	config: VideoGenerationConfig,
	baseRequest: PluginVideoGenerateRequest,
	capability: string,
): Promise<PluginVideoJobHandle> {
	const models = context.models;
	if (baseRequest.providerId !== undefined || baseRequest.modelId !== undefined) {
		return await models.submitVideoJob(baseRequest);
	}
	const policies =
		context.dependencies?.get<PluginRoutingPoliciesPort>(MEDIA_ROUTING_POLICIES_BINDING) ??
		undefined;
	const candidates = policyCandidates(policies?.list() ?? [], capability, config);
	let lastError: unknown;
	for (const candidate of candidates) {
		try {
			return await models.submitVideoJob({
				...baseRequest,
				modelId: candidate.modelId,
				providerId: candidate.providerId,
			});
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError !== undefined) throw lastError;
	return await models.submitVideoJob(baseRequest);
}

function registerTools(context: PluginContext, config: VideoGenerationConfig): void {
	const log = toolsLogger(context);
	const generateTool: PluginTool = {
		description: config.generateToolDescription,
		async execute(input, invocation: ToolInvocationContext) {
			const conversationId = invocation.conversationId;
			try {
				if (conversationId === undefined)
					throw new Error("Video generation requires a conversation");
				// Settings are re-read per call so a mode or pin change applies without a restart.
				const current = await readConfig(context);
				if (!current.enabled) throw new Error("Video generation is disabled");
				const tasks = context.tasks;
				if (tasks === undefined) throw new Error("Durable task scheduling is unavailable");
				const prompt = requiredString(input, "prompt");
				const negativePrompt = optionalString(input, "negativePrompt");
				const aspectRatio = optionalString(input, "aspectRatio") ?? current.defaultAspectRatio;
				const durationSeconds =
					optionalInt(input, "durationSeconds") ?? current.defaultDurationSeconds;
				const resolution = optionalString(input, "resolution") ?? current.defaultResolution;
				const modelId = optionalString(input, "modelId");
				const providerId = optionalString(input, "providerId");
				const referenceMediaIds = optionalStringArray(input, "referenceMediaIds");
				const sendToChat = input.sendToChat !== false;
				const signal = invocation.signal;

				const referenceImages = await resolveReferenceImages(context, referenceMediaIds);
				const capability =
					referenceImages.length > 0
						? MODEL_CAPABILITIES.videoImageToVideo
						: MODEL_CAPABILITIES.videoGenerate;
				const request: PluginVideoGenerateRequest = {
					prompt: applyPromptConstraints(prompt, current.promptConstraints),
					...(aspectRatio === undefined ? {} : { aspectRatio }),
					...(durationSeconds === undefined ? {} : { durationSeconds }),
					...(modelId === undefined ? {} : { modelId }),
					...(negativePrompt === undefined ? {} : { negativePrompt }),
					...(providerId === undefined ? {} : { providerId }),
					...(referenceImages.length === 0 ? {} : { referenceImages }),
					...(resolution === undefined ? {} : { resolution }),
					...(signal === undefined ? {} : { signal }),
				};
				const requestWithPins: PluginVideoGenerateRequest =
					request.providerId !== undefined || request.modelId !== undefined
						? request
						: {
								...request,
								...(current.modelId === undefined ? {} : { modelId: current.modelId }),
								...(current.providerId === undefined ? {} : { providerId: current.providerId }),
							};

				const handle = await submitWithPolicy(context, current, requestWithPins, capability);
				const now = Date.now();
				const pollAfterMs = Math.max(MIN_POLL_AFTER_MS, handle.pollAfterMs ?? current.pollAfterMs);
				const payload: VideoPollTaskPayload = {
					conversationId,
					jobId: handle.jobId,
					maxWaitMs: current.maxWaitMs,
					modelId: handle.modelId,
					pollAfterMs,
					prompt,
					providerId: handle.providerId,
					sendToChat,
					startedAtMs: now,
				};
				// The durable conversation id lives in the payload rather than
				// `plugin_tasks.conversation_id`, which references `conversations.id` and would make
				// polling hold the conversation lock.
				const task = await tasks.create({
					kind: VIDEO_POLL_TASK_KIND,
					maxAttempts: MAX_POLL_ATTEMPTS,
					nextRunAtMs: now + pollAfterMs,
					payload,
				});
				await context.audit?.record({
					action: AUDIT_SUBMITTED,
					actorId: conversationId,
					actorKind: "agent",
					payload: {
						jobId: handle.jobId,
						modelId: handle.modelId,
						providerId: handle.providerId,
						taskId: task.id,
					},
					result: "ok",
					targetId: task.id,
					targetKind: "plugin-task",
				});
				log.debug("video generation job submitted", {
					conversationId,
					jobId: handle.jobId,
					modelId: handle.modelId,
					providerId: handle.providerId,
					taskId: task.id,
				});
				return text({
					jobId: handle.jobId,
					modelId: handle.modelId,
					providerId: handle.providerId,
					status: "submitted",
					taskId: task.id,
				});
			} catch (error) {
				await context.audit?.record({
					action: AUDIT_FAILED,
					actorId: conversationId ?? "unknown",
					actorKind: "agent",
					payload: { error: errorText(error) },
					reason: errorText(error),
					result: "failed",
					...(conversationId === undefined ? {} : { targetId: conversationId }),
					targetKind: "conversation",
				});
				return text({ error: errorText(error) });
			}
		},
		lazy: true,
		modelName: VIDEO_GENERATION_MODEL_NAME,
		name: VIDEO_GENERATION_TOOL,
		parameters: {
			additionalProperties: false,
			properties: {
				aspectRatio: {
					description: "Optional aspect ratio (e.g. '16:9', '9:16', '1:1').",
					type: "string",
				},
				durationSeconds: {
					description: "Optional target duration in seconds.",
					minimum: 1,
					type: "integer",
				},
				modelId: {
					description: "Optional specific video model id.",
					type: "string",
				},
				negativePrompt: {
					description: "Optional negative prompt describing what to avoid.",
					type: "string",
				},
				prompt: {
					description: "Text description of the video to generate.",
					type: "string",
				},
				providerId: {
					description: "Optional specific model provider id (e.g. 'acp:antigravity').",
					type: "string",
				},
				referenceMediaIds: {
					description: "Optional stored image media IDs for image-to-video generation.",
					items: { type: "string" },
					type: "array",
				},
				resolution: {
					description: "Optional output resolution (e.g. '720p', '1080p', '1280x720').",
					type: "string",
				},
				sendToChat: {
					description: "When true (default), deliver the completed video to this chat.",
					type: "boolean",
				},
			},
			required: ["prompt"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "both",
			timeoutMs: 120_000,
			visibility: "model",
		},
		requiredPermissions: ["tools", "tasks.create"],
		surface: "both",
	};

	const statusTool: PluginTool = {
		description: config.statusToolDescription,
		async execute(input) {
			try {
				const tasks = context.tasks;
				if (tasks === undefined) throw new Error("Durable task scheduling is unavailable");
				const taskId = requiredString(input, "taskId");
				const task = await tasks.get(taskId);
				if (task === undefined) throw new Error(`Video task ${taskId} was not found`);
				return text({
					attempts: task.attempts,
					nextRunAtMs: task.nextRunAtMs,
					outcome: task.outcome ?? null,
					status: task.status,
					taskId: task.id,
				});
			} catch (error) {
				return text({ error: errorText(error) });
			}
		},
		lazy: true,
		modelName: VIDEO_JOB_STATUS_MODEL_NAME,
		name: VIDEO_JOB_STATUS_TOOL,
		parameters: {
			additionalProperties: false,
			properties: {
				taskId: {
					description: "The taskId returned by generate_video.",
					type: "string",
				},
			},
			required: ["taskId"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 4,
			surface: "both",
			timeoutMs: 30_000,
			visibility: "model",
		},
		requiredPermissions: ["tools", "tasks.get"],
		surface: "both",
	};

	context.tools.register(generateTool);
	context.tools.register(statusTool);
}

/** One durable poll of an in-flight provider job. Never holds the conversation lock. */
async function pollTask(
	context: PluginContext,
	task: PluginTask,
): Promise<PluginTaskExecutionResult> {
	const payload = parsePayload(task.payload);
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
	let stored: PluginMediaRecord;
	if (status.video.bytes !== undefined) {
		stored = await media.store({
			bytes: status.video.bytes,
			...dimensions,
			kind: "video",
			metadata,
			mimeType: status.video.mimeType,
			source: "generated",
		});
	} else if (status.video.url !== undefined && media.storeFromUrl !== undefined) {
		stored = await media.storeFromUrl(status.video.url, {
			...dimensions,
			kind: "video",
			metadata,
			mimeType: status.video.mimeType,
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
		targetId: task.id,
		targetKind: "plugin-task",
	});
	context.logger.info("video generation completed", {
		conversationId: payload.conversationId,
		delivered,
		jobId: payload.jobId,
		mediaId: stored.id,
		taskId: task.id,
	});

	return {
		logs: [`stored mediaId=${stored.id} delivered=${String(delivered)}`],
		outcome: {
			delivered,
			jobId: payload.jobId,
			mediaId: stored.id,
			status: "succeeded",
		},
		stop: true,
	};
}

/** Enabled video-generation models visible to the panel, filtered by the configured mode. */
async function listCapabilityModels(
	context: PluginContext,
	config: VideoGenerationConfig,
): Promise<readonly PluginModelInfo[]> {
	const seen = new Map<string, PluginModelInfo>();
	for (const capability of VIDEO_CAPABILITIES) {
		for (const model of await context.models.listModels({ capability })) {
			if (!providerMatchesMode(model.providerId, config.mode)) continue;
			seen.set(`${model.providerId}:${model.id}`, model);
		}
	}
	return [...seen.values()];
}

function taskSummary(task: PluginTask): Record<string, unknown> {
	const payload = parsePayload(task.payload);
	return {
		attempts: task.attempts,
		createdAtMs: task.createdAtMs,
		jobId: payload?.jobId ?? null,
		modelId: payload?.modelId ?? null,
		nextRunAtMs: task.nextRunAtMs,
		outcome: task.outcome ?? null,
		providerId: payload?.providerId ?? null,
		status: task.status,
		taskId: task.id,
	};
}

interface VideoRuntime {
	readonly disposeHandler: (() => void) | undefined;
	readonly disposeSettings: (() => void) | undefined;
}

const runtimes = new WeakMap<PluginContext, VideoRuntime>();

async function updateStatus(context: PluginContext, config: VideoGenerationConfig): Promise<void> {
	if (!config.enabled) {
		context.ui.setStatus({
			code: "status_disabled",
			level: "unknown",
			summary: "Video generation is disabled",
		});
		return;
	}
	const models = await listCapabilityModels(context, config).catch(() => []);
	const active = await context.tasks
		?.list({ kind: VIDEO_POLL_TASK_KIND, status: ["pending", "running"], limit: 50 })
		.catch(() => []);
	context.ui.setStatus({
		code: models.length > 0 ? "status_ready" : "status_no_models",
		level: models.length > 0 ? "ok" : "warning",
		metrics: { active: active?.length ?? 0, mode: config.mode, models: models.length },
		summary:
			models.length > 0
				? `${models.length} video model(s) available`
				: "No video-generation model matches the configured mode",
	});
}

export const videoGenerationPlugin: TsukaimaPlugin = {
	manifest: videoGenerationManifest,
	rootDir: fileURLToPath(new URL("../", import.meta.url)),
	async setup(context) {
		const initial = await readConfig(context);
		registerTools(context, initial);
		const disposeHandler = context.tasks?.registerHandler(
			VIDEO_POLL_TASK_KIND,
			async (task) => await pollTask(context, task),
		);
		context.rpc.register(VIDEO_GENERATION_RPC_LIST_MODELS, async () => {
			const config = await readConfig(context);
			return { models: await listCapabilityModels(context, config) };
		});
		context.rpc.register(VIDEO_GENERATION_RPC_LIST_TASKS, async (input) => {
			const limit = isPlainObject(input) && typeof input.limit === "number" ? input.limit : 20;
			const tasks = await context.tasks?.list({ kind: VIDEO_POLL_TASK_KIND, limit });
			return { tasks: (tasks ?? []).map(taskSummary) };
		});
		context.rpc.register(VIDEO_GENERATION_RPC_CANCEL_TASK, async (input) => {
			const taskId = isPlainObject(input) && typeof input.taskId === "string" ? input.taskId : "";
			if (taskId.length === 0) return { cancelled: false };
			const task = await context.tasks?.get(taskId);
			const payload = task === undefined ? undefined : parsePayload(task.payload);
			if (payload !== undefined) {
				await context.models
					.cancelVideoJob?.({
						jobId: payload.jobId,
						modelId: payload.modelId,
						providerId: payload.providerId,
					})
					.catch(() => undefined);
			}
			const cancelled = await context.tasks?.cancel(taskId);
			return { cancelled: cancelled !== undefined };
		});
		const disposeSettings = context.settings?.onChange(async (next) => {
			const config = parseVideoGenerationConfig(recordValue(next));
			// Re-register so editable tool descriptions reach the model catalog immediately.
			context.tools.unregister(VIDEO_GENERATION_TOOL);
			context.tools.unregister(VIDEO_JOB_STATUS_TOOL);
			registerTools(context, config);
			await updateStatus(context, config);
		});
		runtimes.set(context, { disposeHandler, disposeSettings });
		await updateStatus(context, initial);
		context.logger.info("video-generation ready", {
			enabled: initial.enabled,
			mode: initial.mode,
		});
	},
	teardown(context) {
		const runtime = runtimes.get(context);
		runtimes.delete(context);
		runtime?.disposeHandler?.();
		runtime?.disposeSettings?.();
		context.ui.setStatus(null);
		context.logger.info("video-generation stopped");
	},
};

export default videoGenerationPlugin;
export { VIDEO_GENERATION_PLUGIN_ID as PLUGIN_ID };
