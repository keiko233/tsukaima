import { describe, expect, test } from "bun:test";
import {
	createPluginContext,
	LocalTaskBridge,
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	type PluginContext,
	type PluginLogger,
	type PluginMediaApi,
	type PluginMediaRecord,
	type PluginModelProvider,
	type PluginOutboundApi,
	type PluginSettingsApi,
	type PluginTask,
	type PluginVideoGenerateRequest,
	type PluginVideoJobStatus,
	type PluginRoutingPolicy,
} from "@tsukaima/sdk";
import {
	applyPromptConstraints,
	DEFAULT_VIDEO_GENERATE_TOOL_DESCRIPTION,
	parseVideoGenerationConfig,
	providerMatchesMode,
	videoGenerationPlugin,
} from "./index.ts";
import {
	VIDEO_GENERATION_TOOL,
	VIDEO_JOB_STATUS_TOOL,
	VIDEO_POLL_TASK_KIND,
	videoGenerationManifest,
} from "./manifest.ts";

const MP4_BYTES = new Uint8Array([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34,
]);

const quietLogger: PluginLogger = {
	debug: () => {},
	error: () => {},
	info: () => {},
	trace: () => {},
	warn: () => {},
};

interface Harness {
	readonly context: PluginContext;
	readonly outboundParts: { conversationId: string; partTypes: readonly string[] }[];
	readonly submitted: PluginVideoGenerateRequest[];
	readonly tasks: LocalTaskBridge;
	readonly usage: { capability: string; count: number }[];
}

function mediaRecord(overrides: Partial<PluginMediaRecord> = {}): PluginMediaRecord {
	return {
		createdAt: "2026-12-08T00:00:00.000Z",
		durationMs: 4_000,
		expiresAt: null,
		height: 720,
		id: "video-1",
		kind: "video",
		mimeType: "video/mp4",
		sha256: "sha-video",
		sizeBytes: MP4_BYTES.byteLength,
		source: "generated",
		width: 1280,
		...overrides,
	};
}

function createHarness(
	options: {
		readonly config?: Record<string, unknown>;
		readonly poll?: () => PluginVideoJobStatus;
		readonly policies?: readonly PluginRoutingPolicy[];
	} = {},
): Harness {
	const submitted: PluginVideoGenerateRequest[] = [];
	const usage: { capability: string; count: number }[] = [];
	const outboundParts: { conversationId: string; partTypes: readonly string[] }[] = [];
	let pollCount = 0;
	const media: PluginMediaApi = {
		findById: async () => undefined,
		findBySha: async () => undefined,
		readBytes: async () => MP4_BYTES,
		store: async () => mediaRecord(),
		storeFromUrl: async () => mediaRecord({ id: "video-url" }),
	};
	const outbound: PluginOutboundApi = {
		recordInteraction: async () => {},
		send: async () => ({}),
		sendToConversation: async (input) => {
			outboundParts.push({
				conversationId: input.conversationId,
				partTypes: input.parts.map((part) => part.type),
			});
			return {};
		},
	};
	const settings: PluginSettingsApi<Record<string, unknown>> = {
		get: async () => options.config ?? {},
		onChange: () => () => {},
	};
	const provider: PluginModelProvider = {
		createPort: () => {
			throw new Error("chat port not used");
		},
		id: "test-video-provider",
		isConfigured: () => true,
		listModels: () => [
			{
				capabilities: ["video.generate", "video.image2video"],
				id: "veo-test",
				input: ["text", "image"],
				output: ["video"],
			},
		],
		pollVideoJob: () => {
			pollCount += 1;
			return (
				options.poll?.() ??
				(pollCount === 1
					? { pollAfterMs: 500, progress: 50, status: "running" as const }
					: {
							status: "succeeded" as const,
							video: {
								bytes: MP4_BYTES,
								durationMs: 4_000,
								height: 720,
								mimeType: "video/mp4",
								width: 1280,
							},
						})
			);
		},
		submitVideoJob: (request) => {
			submitted.push(request);
			return {
				jobId: "vid-job-1",
				modelId: request.modelId ?? "veo-test",
				pollAfterMs: 500,
				providerId: request.providerId ?? "test-video-provider",
			};
		},
	};
	const tasks = new LocalTaskBridge({
		grantedPermissions: videoGenerationManifest.permissions,
		pluginId: videoGenerationManifest.name,
	});
	const context = createPluginContext({
		dependencies: {
			get: <T = unknown>(key: string): T | undefined => {
				if (key === MEDIA_ROUTING_POLICIES_BINDING) {
					return { list: () => options.policies ?? [] } as T;
				}
				if (key === MEDIA_USAGE_RECORDER_BINDING) {
					return {
						record: (entry: { capability: string; count: number }) => {
							usage.push({ capability: entry.capability, count: entry.count });
						},
					} as T;
				}
				return undefined;
			},
		},
		grantedPermissions: videoGenerationManifest.permissions,
		logger: quietLogger,
		manifest: videoGenerationManifest,
		media,
		models: {
			cancelVideoJob: async () => {},
			complete: async () => {
				throw new Error("not used");
			},
			decideChoice: async () => {
				throw new Error("not used");
			},
			embed: async () => {
				throw new Error("not used");
			},
			findModel: async () => undefined,
			generateImage: async () => {
				throw new Error("not used");
			},
			getProvider: (id) => (id === provider.id ? provider : undefined),
			listModels: async () => [
				{
					capabilities: ["video.generate", "video.image2video"],
					id: "veo-test",
					providerId: provider.id,
				},
			],
			listProviders: () => [provider],
			pollVideoJob: async (handle) => provider.pollVideoJob!(handle),
			registerProvider: () => () => {},
			submitVideoJob: async (request) => provider.submitVideoJob!(request),
			transcribeAudio: async () => {
				throw new Error("not used");
			},
		},
		outbound,
		pluginId: videoGenerationManifest.name,
		settings: settings as PluginSettingsApi,
		tasks,
	});
	return { context, outboundParts, submitted, tasks, usage };
}

function toolOf(context: PluginContext, name: string) {
	const tool = context.tools.list().find((entry) => entry.name === name);
	if (tool === undefined) throw new Error(`${name} tool missing`);
	return tool;
}

function parseOutput(result: { content: readonly { text: string; type: string }[] }): unknown {
	const first = result.content[0];
	return JSON.parse(first?.text ?? "{}") as unknown;
}

async function submitJob(harness: Harness): Promise<string> {
	const result = await toolOf(harness.context, VIDEO_GENERATION_TOOL).execute(
		{ durationSeconds: 4, prompt: "Ocean waves at dusk" },
		{ conversationId: "conv-1" },
	);
	const submission = parseOutput(result) as { status: string; taskId: string };
	expect(submission.status).toBe("submitted");
	return submission.taskId;
}

async function pollTask(harness: Harness, taskId: string): Promise<PluginTask> {
	const task = await harness.tasks.get(taskId);
	if (task === undefined) throw new Error("video task missing");
	return task;
}

describe("video-generation config", () => {
	test("defaults are safe and malformed values fall back", () => {
		const config = parseVideoGenerationConfig({});
		expect(config.enabled).toBe(true);
		expect(config.mode).toBe("auto");
		expect(config.pollAfterMs).toBe(3_000);
		expect(config.maxWaitMs).toBe(600_000);
		expect(config.generateToolDescription).toBe(DEFAULT_VIDEO_GENERATE_TOOL_DESCRIPTION);
		const malformed = parseVideoGenerationConfig({
			maxWaitMs: 1,
			mode: "nonsense",
			pollAfterMs: 1,
		});
		expect(malformed.maxWaitMs).toBe(10_000);
		expect(malformed.pollAfterMs).toBe(500);
		expect(malformed.mode).toBe("auto");
	});

	test("prompt constraints append without rewriting the user prompt", () => {
		expect(applyPromptConstraints("waves", "no logos")).toBe("waves\n\nno logos");
		expect(applyPromptConstraints("waves", undefined)).toBe("waves");
	});

	test("mode filters ACP and API provider families", () => {
		expect(providerMatchesMode("acp:antigravity", "acp")).toBe(true);
		expect(providerMatchesMode("openai-compatible", "acp")).toBe(false);
		expect(providerMatchesMode("openai-compatible", "api")).toBe(true);
	});
});

describe("video-generation plugin", () => {
	test("registers both tools with backward-compatible model names", async () => {
		const harness = createHarness();
		await videoGenerationPlugin.setup(harness.context);
		const generate = toolOf(harness.context, VIDEO_GENERATION_TOOL);
		const status = toolOf(harness.context, VIDEO_JOB_STATUS_TOOL);
		expect(generate.modelName).toBe("generate_video");
		expect(status.modelName).toBe("video_job_status");
		expect(generate.surface).toBe("both");
		expect(generate.lazy).toBe(true);
		expect(generate.description).toContain("生视频");
	});

	test("submits a durable task, polls it, stores the video, and delivers it", async () => {
		const harness = createHarness();
		await videoGenerationPlugin.setup(harness.context);
		const taskId = await submitJob(harness);
		expect(harness.submitted[0]?.durationSeconds).toBe(4);

		const task = await pollTask(harness, taskId);
		expect(task.kind).toBe(VIDEO_POLL_TASK_KIND);
		// Polling must not hold the conversation lock, so no conversation id is stored on the row.
		expect(task.conversationId).toBeUndefined();

		const first = await harness.tasks.run(taskId);
		expect(first?.stop).toBeUndefined();
		expect(first?.outcome).toEqual({ progress: 50, status: "running" });

		const second = await harness.tasks.run(taskId);
		expect(second?.stop).toBe(true);
		expect(second?.outcome).toMatchObject({
			delivered: true,
			jobId: "vid-job-1",
			mediaId: "video-1",
			status: "succeeded",
		});
		expect(harness.outboundParts).toEqual([{ conversationId: "conv-1", partTypes: ["video"] }]);
		expect(harness.usage).toEqual([{ capability: "video.generate", count: 1 }]);
	});

	test("video_job_status reports the durable task", async () => {
		const harness = createHarness();
		await videoGenerationPlugin.setup(harness.context);
		const taskId = await submitJob(harness);
		const result = await toolOf(harness.context, VIDEO_JOB_STATUS_TOOL).execute(
			{ taskId },
			{ conversationId: "conv-1" },
		);
		expect(parseOutput(result)).toMatchObject({ status: "pending", taskId });
	});

	test("a non-retryable provider failure stops the task with an audited error", async () => {
		const harness = createHarness({
			poll: () => ({ error: "provider rejected the prompt", status: "failed" }),
		});
		await videoGenerationPlugin.setup(harness.context);
		const taskId = await submitJob(harness);
		const result = await harness.tasks.run(taskId);
		expect(result?.stop).toBe(true);
		expect(result?.outcome).toMatchObject({
			error: "provider rejected the prompt",
			status: "failed",
		});
	});

	test("a timed-out job stops instead of polling forever", async () => {
		const harness = createHarness({ config: { maxWaitMs: 10_000 } });
		await videoGenerationPlugin.setup(harness.context);
		const taskId = await submitJob(harness);
		const task = await pollTask(harness, taskId);
		await harness.tasks.update(taskId, {
			payload: { ...(task.payload as Record<string, unknown>), startedAtMs: 0 },
		});
		const result = await harness.tasks.run(taskId);
		expect(result?.stop).toBe(true);
		expect(result?.outcome).toMatchObject({
			error: "Video generation timed out",
			status: "failed",
		});
	});

	test("applies configured defaults, pins, and prompt constraints", async () => {
		const harness = createHarness({
			config: {
				defaultAspectRatio: "9:16",
				defaultDurationSeconds: 6,
				defaultResolution: "720p",
				modelId: "pinned-video",
				promptConstraints: "no logos",
				providerId: "pinned-provider",
			},
		});
		await videoGenerationPlugin.setup(harness.context);
		await submitJob(harness);
		expect(harness.submitted[0]).toMatchObject({
			aspectRatio: "9:16",
			modelId: "pinned-video",
			providerId: "pinned-provider",
			resolution: "720p",
		});
		expect(harness.submitted[0]?.prompt).toBe("Ocean waves at dusk\n\nno logos");
	});

	test("a disabled plugin refuses the call instead of submitting", async () => {
		const harness = createHarness({ config: { enabled: false } });
		await videoGenerationPlugin.setup(harness.context);
		const result = await toolOf(harness.context, VIDEO_GENERATION_TOOL).execute(
			{ prompt: "nope" },
			{ conversationId: "conv-1" },
		);
		expect(parseOutput(result)).toMatchObject({ error: "Video generation is disabled" });
		expect(harness.submitted).toHaveLength(0);
	});

	test("falls back across routing policies", async () => {
		const attempted: string[] = [];
		const harness = createHarness({
			policies: [
				{
					capability: "video.generate",
					fallbacks: [{ modelId: "backup-model", providerId: "backup-video" }],
					primary: { modelId: "primary-model", providerId: "primary-video" },
				},
			],
		});
		const original = harness.context.models.submitVideoJob;
		harness.context.models.submitVideoJob = async (request) => {
			attempted.push(`${request.providerId}:${request.modelId}`);
			if (request.providerId === "primary-video") throw new Error("primary rate limited");
			return await original(request);
		};
		await videoGenerationPlugin.setup(harness.context);
		await submitJob(harness);
		expect(attempted).toEqual(["primary-video:primary-model", "backup-video:backup-model"]);
	});
});
