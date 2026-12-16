import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { conversations } from "@tsukaima/db";
import type { PluginImageGenerateRequest, PluginVideoGenerateRequest } from "@tsukaima/sdk";
import {
	IMAGE_GENERATION_TOOL,
	IMAGE_GENERATION_PLUGIN_ID,
} from "@tsukaima-plugin/image-generation";
import {
	VIDEO_GENERATION_PLUGIN_ID,
	VIDEO_GENERATION_TOOL,
	VIDEO_JOB_STATUS_TOOL,
} from "@tsukaima-plugin/video-generation";
import { createApp } from "../src/app.ts";
import { createPluginMediaBridge } from "../src/services/plugin-media.ts";
import { createLocalChat, listMessagePage } from "../src/services/webui.ts";

const directories: string[] = [];

afterEach(async () => {
	while (directories.length > 0) {
		const dir = directories.pop();
		if (dir !== undefined) await rm(dir, { force: true, recursive: true });
	}
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const GENERATED_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const MP4_BYTES = new Uint8Array([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34,
]);

async function invokeTool(
	lifecycle: ReturnType<typeof createApp>["lifecycle"],
	name: string,
	input: Record<string, unknown>,
	conversationId: string,
) {
	const result = await lifecycle.pluginHost.invokeTool(name, input, { conversationId });
	if (!result.ok) throw new Error(`tool ${name} failed: ${result.reason}`);
	const first = result.result.content[0];
	return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

async function durableIdFor(
	lifecycle: ReturnType<typeof createApp>["lifecycle"],
	sessionId: string,
): Promise<string> {
	const [sessionRow] =
		(await lifecycle.domainDatabase
			?.select({ durableConversationId: conversations.durableConversationId })
			.from(conversations)
			.where(eq(conversations.id, sessionId))
			.limit(1)) ?? [];
	const durableId = sessionRow?.durableConversationId;
	if (durableId === undefined) throw new Error("Durable conversation id missing");
	return durableId;
}

describe("media generation phase 3", () => {
	test("generates an image, stores it in MediaService, records usage, and sends to conversation", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-media-gen-"));
		directories.push(directory);
		const { lifecycle } = createApp({
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();
		const created = await createLocalChat(lifecycle, {
			sessionTitle: "Image Gen Test",
			title: "Image Gen Chat",
		});
		const durableId = await durableIdFor(lifecycle, created.sessionId);

		const calls: PluginImageGenerateRequest[] = [];
		const unregister = lifecycle.pluginHost.registerModelProvider("test-image-owner", {
			id: "test-image-provider",
			isConfigured: () => true,
			listModels: () => [
				{
					capabilities: ["image.generate", "image.edit"],
					id: "flux-pro",
					input: ["text", "image"],
					output: ["image"],
				},
			],
			createPort: () => {
				throw new Error("chat port not used");
			},
			generateImage: (request) => {
				calls.push(request);
				return {
					images: [
						{
							bytes: GENERATED_PNG_BYTES,
							height: 512,
							mimeType: "image/png",
							revisedPrompt: "A crisp watercolor landscape",
							width: 512,
						},
					],
					modelId: request.modelId ?? "flux-pro",
					providerId: "test-image-provider",
				};
			},
		});

		try {
			const reference = await lifecycle.media.store({
				bytes: PNG_BYTES,
				kind: "image",
				mimeType: "image/png",
				source: "webui",
			});
			const parsed = await invokeTool(
				lifecycle,
				IMAGE_GENERATION_TOOL,
				{
					aspectRatio: "1:1",
					prompt: "A watercolor landscape",
					referenceMediaIds: [reference.id],
				},
				durableId,
			);
			expect(parsed.count).toBe(1);
			expect(parsed.delivered).toBe(true);
			expect(parsed.modelId).toBe("flux-pro");
			expect(parsed.providerId).toBe("test-image-provider");
			expect(parsed.revisedPrompts).toEqual(["A crisp watercolor landscape"]);
			const mediaIds = parsed.mediaIds as string[];
			expect(mediaIds).toHaveLength(1);
			expect(calls[0]?.referenceImages).toHaveLength(1);

			const stored = await lifecycle.media.findById(mediaIds[0]!);
			expect(stored?.kind).toBe("image");
			expect(stored?.source).toBe("generated");
			expect(
				lifecycle.modelUsageLedger.records.some(
					(entry) => entry.kind === "image" && entry.count === 1 && entry.modelId === "flux-pro",
				),
			).toBe(true);

			const page = await listMessagePage(lifecycle, { limit: 10, sessionId: created.sessionId });
			const outboundMessage = page.messages.find((item) => item.direction === "outbound");
			expect(outboundMessage).toBeDefined();
			expect(outboundMessage?.parts[0]).toMatchObject({
				mediaId: mediaIds[0],
				type: "image",
			});
		} finally {
			unregister();
			await lifecycle.stop();
		}
	});

	test("falls back across routingPolicies and blocks private image URLs via SSRF guard", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-media-fallback-"));
		directories.push(directory);
		const { lifecycle } = createApp({
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();

		try {
			const bridge = createPluginMediaBridge(lifecycle.media, "test-plugin", ["media.write"]);
			await expect(
				bridge.storeFromUrl?.("http://127.0.0.1:9999/secret.png", { kind: "image" }),
			).rejects.toThrow();

			const attempted: string[] = [];
			const unregisterPrimary = lifecycle.pluginHost.registerModelProvider("primary-owner", {
				id: "primary-img",
				createPort: () => {
					throw new Error("chat port not used");
				},
				generateImage: (request) => {
					attempted.push(`${request.providerId}:${request.modelId}`);
					throw new Error("primary rate limited");
				},
				isConfigured: () => true,
				listModels: () => [
					{ capabilities: ["image.generate"], id: "primary-model", output: ["image"] },
				],
			});
			const unregisterBackup = lifecycle.pluginHost.registerModelProvider("backup-owner", {
				id: "backup-img",
				createPort: () => {
					throw new Error("chat port not used");
				},
				generateImage: (request) => {
					attempted.push(`${request.providerId}:${request.modelId}`);
					return {
						images: [{ bytes: PNG_BYTES, mimeType: "image/png" }],
						modelId: request.modelId ?? "backup-model",
						providerId: request.providerId ?? "backup-img",
					};
				},
				isConfigured: () => true,
				listModels: () => [
					{ capabilities: ["image.generate"], id: "backup-model", output: ["image"] },
				],
			});
			lifecycle.routingPolicies = [
				{
					capability: "image.generate",
					fallbacks: [{ modelId: "backup-model", providerId: "backup-img" }],
					primary: { modelId: "primary-model", providerId: "primary-img" },
				},
			];
			try {
				const created = await createLocalChat(lifecycle, {
					sessionTitle: "Fallback Test",
					title: "Fallback Chat",
				});
				const durableId = await durableIdFor(lifecycle, created.sessionId);
				const parsed = await invokeTool(
					lifecycle,
					IMAGE_GENERATION_TOOL,
					{ prompt: "test fallback", sendToChat: false },
					durableId,
				);
				expect(parsed.delivered).toBe(false);
				expect(attempted).toEqual(["primary-img:primary-model", "backup-img:backup-model"]);
			} finally {
				unregisterPrimary();
				unregisterBackup();
			}
		} finally {
			await lifecycle.stop();
		}
	});

	test("submits async video job, polls across durable tasks, stores video, and delivers to chat", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-video-gen-"));
		directories.push(directory);
		const { lifecycle } = createApp({
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();
		const created = await createLocalChat(lifecycle, {
			sessionTitle: "Video Gen Test",
			title: "Video Gen Chat",
		});
		const durableId = await durableIdFor(lifecycle, created.sessionId);

		const submitted: PluginVideoGenerateRequest[] = [];
		let pollCount = 0;
		const unregister = lifecycle.pluginHost.registerModelProvider("test-video-owner", {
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
			createPort: () => {
				throw new Error("chat port not used");
			},
			submitVideoJob: (request) => {
				submitted.push(request);
				return {
					jobId: "vid-job-1",
					modelId: request.modelId ?? "veo-test",
					pollAfterMs: 500,
					providerId: "test-video-provider",
				};
			},
			pollVideoJob: () => {
				pollCount += 1;
				if (pollCount === 1) {
					return { pollAfterMs: 500, progress: 50, status: "running" };
				}
				return {
					status: "succeeded",
					video: {
						bytes: MP4_BYTES,
						durationMs: 4_000,
						height: 720,
						mimeType: "video/mp4",
						width: 1280,
					},
				};
			},
		});

		try {
			const submission = (await invokeTool(
				lifecycle,
				VIDEO_GENERATION_TOOL,
				{ durationSeconds: 4, prompt: "Ocean waves at dusk" },
				durableId,
			)) as { jobId: string; status: string; taskId: string };
			expect(submission.status).toBe("submitted");
			expect(submission.jobId).toBe("vid-job-1");
			expect(submitted[0]?.durationSeconds).toBe(4);

			// The plugin owns the durable polling state machine; one tick per provider poll. The
			// task is rescheduled behind the provider's suggested delay, so make it due first.
			const dueNow = async (taskId: string): Promise<void> => {
				const tasks = lifecycle.pluginHost.context(VIDEO_GENERATION_PLUGIN_ID)?.tasks;
				if (tasks === undefined) throw new Error("video-generation task API missing");
				await tasks.update(taskId, { nextRunAtMs: Date.now() - 1 });
			};
			await dueNow(submission.taskId);
			await lifecycle.pluginTasks.tick();
			const afterFirstPoll = (await invokeTool(
				lifecycle,
				VIDEO_JOB_STATUS_TOOL,
				{ taskId: submission.taskId },
				durableId,
			)) as { outcome: unknown; status: string };
			expect(afterFirstPoll.status).toBe("pending");
			expect(afterFirstPoll.outcome).toEqual({ progress: 50, status: "running" });

			await dueNow(submission.taskId);
			await lifecycle.pluginTasks.tick();
			const completed = (await invokeTool(
				lifecycle,
				VIDEO_JOB_STATUS_TOOL,
				{ taskId: submission.taskId },
				durableId,
			)) as { outcome: { delivered: boolean; mediaId: string; status: string }; status: string };
			expect(completed.status).toBe("completed");
			const outcome = completed.outcome;
			expect(outcome.status).toBe("succeeded");
			expect(outcome.delivered).toBe(true);

			const stored = await lifecycle.media.findById(outcome.mediaId);
			expect(stored?.kind).toBe("video");
			expect(stored?.source).toBe("generated");
			expect(stored?.durationMs).toBe(4_000);
			expect(
				lifecycle.modelUsageLedger.records.some(
					(entry) => entry.kind === "video" && entry.count === 1 && entry.modelId === "veo-test",
				),
			).toBe(true);

			const page = await listMessagePage(lifecycle, { limit: 10, sessionId: created.sessionId });
			const outboundMessage = page.messages.find((item) => item.direction === "outbound");
			expect(outboundMessage?.parts[0]).toMatchObject({
				mediaId: outcome.mediaId,
				type: "video",
			});
		} finally {
			unregister();
			await lifecycle.stop();
		}
	});

	test("exposes media-generation turn hints and Chinese/English tool_search keywords when media providers exist", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-media-hints-"));
		directories.push(directory);
		const { lifecycle } = createApp({
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();

		try {
			const created = await createLocalChat(lifecycle, {
				sessionTitle: "Media Hints Test",
				title: "Media Hints Chat",
			});
			const durableId = await durableIdFor(lifecycle, created.sessionId);

			// Without any media provider configured, media-generation hints stay absent.
			const emptySections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: durableId,
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(emptySections.some((section) => section.key === "media-generation")).toBe(false);

			const unregisterAgy = lifecycle.pluginHost.registerModelProvider("acp", {
				id: "acp:antigravity",
				isConfigured: () => true,
				listModels: () => [
					{
						capabilities: ["image.generate", "image.edit", "video.generate"],
						id: "gemini-4-hydrogen-high",
						input: ["text", "image"],
						name: "Gemini 4 Hydrogen (High)",
						output: ["text", "image", "video"],
					},
				],
				createPort: () => {
					throw new Error("not used");
				},
				generateImage: async () => {
					throw new Error("not used");
				},
				submitVideoJob: () => {
					throw new Error("not used");
				},
			});

			try {
				const populatedSections = await lifecycle.contextProvider.renderTurnContext({
					conversationId: durableId,
					inputs: [],
					nowMs: Date.now(),
					triggers: [],
				});
				const mediaSection = populatedSections.find(
					(section) => section.key === "media-generation",
				);
				expect(mediaSection).toBeDefined();
				expect(mediaSection?.text).toContain("generate_image");
				expect(mediaSection?.text).toContain("generate_video");
				expect(mediaSection?.text).toContain('providerId="acp:antigravity"');
				expect(mediaSection?.text).toContain('modelId="gemini-4-hydrogen-high"');

				const workspaceSection = populatedSections.find(
					(section) => section.key === "workspace-models",
				);
				expect(workspaceSection?.text ?? "").not.toContain("tasks such as image generation");

				// Deferred tool descriptions must match both Chinese and English discovery terms,
				// and the model-facing names stay `generate_image` / `generate_video`.
				const imageTool = lifecycle.pluginHost
					.tools()
					.find((tool) => tool.name === IMAGE_GENERATION_TOOL);
				const videoTool = lifecycle.pluginHost
					.tools()
					.find((tool) => tool.name === VIDEO_GENERATION_TOOL);
				expect(imageTool?.description).toContain("生图");
				expect(imageTool?.description).toContain("画图");
				expect(videoTool?.description).toContain("生视频");
				expect(imageTool?.modelName).toBe("generate_image");
				expect(videoTool?.modelName).toBe("generate_video");
			} finally {
				unregisterAgy();
			}
		} finally {
			await lifecycle.stop();
		}
	});

	test("media-generation hints disappear when a media plugin is disabled", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-media-disabled-"));
		directories.push(directory);
		const { lifecycle } = createApp({
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();

		const unregisterAgy = lifecycle.pluginHost.registerModelProvider("acp", {
			id: "acp:antigravity",
			createPort: () => {
				throw new Error("not used");
			},
			generateImage: async () => {
				throw new Error("not used");
			},
			isConfigured: () => true,
			listModels: () => [
				{
					capabilities: ["image.generate", "image.edit", "video.generate"],
					id: "gemini-4-hydrogen-high",
					output: ["text", "image", "video"],
				},
			],
			submitVideoJob: () => {
				throw new Error("not used");
			},
		});

		try {
			const created = await createLocalChat(lifecycle, {
				sessionTitle: "Media Disabled Test",
				title: "Media Disabled Chat",
			});
			const durableId = await durableIdFor(lifecycle, created.sessionId);
			await lifecycle.updatePluginConfig(IMAGE_GENERATION_PLUGIN_ID, { enabled: false });
			await lifecycle.updatePluginConfig(VIDEO_GENERATION_PLUGIN_ID, { enabled: false });

			const sections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: durableId,
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(sections.some((section) => section.key === "media-generation")).toBe(false);
		} finally {
			unregisterAgy();
			await lifecycle.stop();
		}
	});
});
