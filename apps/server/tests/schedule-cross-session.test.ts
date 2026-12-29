import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createAdapterBackedModelPort, createOpenAICompatibleAdapter } from "@tsukaima/core";
import { auditLog, chatObjects, conversations, messages } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import type { TsukaimaLifecycle } from "../src/lifecycle.ts";
import { ADMIN_CHAT_SCHEDULE_SOURCE } from "../src/services/schedule-service.ts";
import type {
	createScheduleToolsExtension,
	SCHEDULE_TOOL_NAMES,
} from "../src/services/schedule-tools.ts";

const directories: string[] = [];
const lifecycles: TsukaimaLifecycle[] = [];

afterEach(async () => {
	await Promise.all(
		lifecycles.splice(0).map((lifecycle) => lifecycle.stop().catch(() => undefined)),
	);
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

function createModel() {
	return createAdapterBackedModelPort({
		adapterPort: {
			resolveAdapter: async (input) => ({
				adapter: createOpenAICompatibleAdapter(input.modelId, {
					apiKey: "synthetic-api-key",
					baseURL: "http://capture.invalid/v1",
					fetch: (async () =>
						Response.json({
							choices: [{ finish_reason: "stop", message: { content: "ok" } }],
							id: "resp-ok",
							model: "capture-model",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						})) as unknown as typeof fetch,
				}),
				modelId: input.modelId,
				providerId: input.providerId,
				supportsReasoning: false,
			}),
		},
		api: "openai-compatible",
		baseUrl: "http://capture.invalid/v1",
		models: [{ capabilities: ["basic-chat", "tool-use"], id: "capture-model" }],
		providerId: "openai-compatible",
	});
}

async function createHarness() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-schedule-cross-"));
	directories.push(directory);
	const { lifecycle } = createApp(
		{
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		},
		{ model: createModel() },
	);
	await lifecycle.start();
	lifecycles.push(lifecycle);
	const host = lifecycle.conversationHost;
	const database = lifecycle.domainDatabase;
	if (host === undefined || database === undefined) throw new Error("lifecycle not ready");
	const extension = (
		lifecycle as unknown as {
			scheduleToolsExtension?: ReturnType<typeof createScheduleToolsExtension>;
		}
	).scheduleToolsExtension;
	if (extension === undefined) throw new Error("schedule tools extension missing");
	return { database, extension, host, lifecycle };
}

function bindTurn(
	lifecycle: TsukaimaLifecycle,
	input: {
		readonly durableConversationId: string;
		readonly requestId?: string;
		readonly senderExternalId?: string;
		readonly whenBusy?: "steer" | "follow-up";
	},
): string {
	const requestId = input.requestId ?? `req-${randomUUID()}`;
	const tracker = lifecycle as unknown as {
		noteTurnSender(turn: {
			readonly conversationId: string;
			readonly senderExternalId?: string;
			readonly submissionRequestId: string;
			readonly whenBusy?: "steer" | "follow-up";
		}): void;
	};
	tracker.noteTurnSender({
		conversationId: input.durableConversationId,
		submissionRequestId: requestId,
		...(input.senderExternalId === undefined ? {} : { senderExternalId: input.senderExternalId }),
		...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
	});
	return requestId;
}

function settleTurn(
	lifecycle: TsukaimaLifecycle,
	durableConversationId: string,
	requestId: string,
): void {
	const tracker = lifecycle as unknown as {
		settleTurnSender(durableConversationId: string, submissionRequestId: string): void;
	};
	tracker.settleTurnSender(durableConversationId, requestId);
}

async function seedSession(
	lifecycle: TsukaimaLifecycle,
	input: {
		readonly channelId?: string | null;
		readonly kind: "private" | "group" | "webui" | "workspace";
		readonly platformConversationId?: string | null;
		readonly status?: "active" | "archived";
		readonly title: string;
	},
) {
	const host = lifecycle.conversationHost!;
	const database = lifecycle.domainDatabase!;
	const durableConversationId = await host.createConversation();
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		channelId: input.channelId === undefined ? "onebot" : input.channelId,
		createdAt: now,
		id: chatId,
		kind: input.kind,
		platformConversationId:
			input.platformConversationId === undefined ? null : input.platformConversationId,
		status: input.status ?? "active",
		title: input.title,
		updatedAt: now,
	});
	await database.insert(conversations).values({
		channelId: input.channelId === undefined ? "onebot" : input.channelId,
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind: input.kind,
		platformConversationId:
			input.platformConversationId === undefined ? null : input.platformConversationId,
		status: input.status ?? "active",
		title: input.title,
		updatedAt: now,
	});
	return { chatId, durableConversationId, sessionId };
}

async function invokeScheduleTool(
	extension: ReturnType<typeof createScheduleToolsExtension>,
	name: (typeof SCHEDULE_TOOL_NAMES)[number],
	args: Record<string, unknown>,
	durableConversationId: string,
): Promise<{ readonly data: Record<string, unknown>; readonly isError: boolean }> {
	const tool = (extension.tools ?? []).find((candidate) => candidate.name === name);
	if (tool === undefined) throw new Error(`Missing schedule tool ${name}`);
	const result = await tool.execute(
		args,
		{ conversationId: Number(durableConversationId) } as unknown as Parameters<
			typeof tool.execute
		>[1],
		undefined as never,
	);
	const outputText = (result.output as readonly { readonly text?: string }[])[0]?.text ?? "{}";
	return {
		data: JSON.parse(outputText) as Record<string, unknown>,
		isError: result.isError === true,
	};
}

function futureIso(offsetMs = 3_600_000): string {
	return new Date(Date.now() + offsetMs).toISOString();
}

describe("cross-session schedule tools", () => {
	test("verified IM admin can create, list, update, cancel, and execute a private chat schedule from a group chat", async () => {
		const { database, extension, lifecycle } = await createHarness();
		await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["10002"] });
		const group = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "group",
			platformConversationId: "20001",
			title: "Synthetic Group",
		});
		const privateChat = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "private",
			platformConversationId: "10003",
			title: "Synthetic Member",
		});
		const webui = await seedSession(lifecycle, {
			channelId: null,
			kind: "webui",
			title: "Synthetic WebUI",
		});
		const otherChannel = await seedSession(lifecycle, {
			channelId: "other-channel",
			kind: "private",
			platformConversationId: "10004",
			title: "Synthetic Other Channel",
		});

		const webuiSchedule = await lifecycle.schedules.create({
			actionKind: "agent_turn",
			ownerId: "webui-admin",
			ownerIsAdmin: true,
			ownerKind: "user",
			prompt: "Synthetic webui-only schedule",
			recurrence: { at: futureIso(), kind: "once" },
			source: "webui",
			targetSessionId: webui.sessionId,
			timeZone: "UTC",
			title: "WebUI schedule",
		});
		const otherChannelSchedule = await lifecycle.schedules.create({
			actionKind: "agent_turn",
			ownerId: "agent",
			ownerKind: "agent",
			prompt: "Synthetic other-channel schedule",
			recurrence: { at: futureIso(), kind: "once" },
			source: "chat-tool",
			targetSessionId: otherChannel.sessionId,
			timeZone: "UTC",
			title: "Other channel schedule",
		});

		const reqId = bindTurn(lifecycle, {
			durableConversationId: group.durableConversationId,
			senderExternalId: "10002",
		});
		try {
			// Invalid input must fail before creating a missing external target row.
			const invalid = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic invalid zone",
					target: { kind: "private", platformConversationId: "19999" },
					timeZone: "Not/AZone",
				},
				group.durableConversationId,
			);
			expect(invalid.isError).toBe(true);
			expect(
				await database
					.select()
					.from(chatObjects)
					.where(eq(chatObjects.platformConversationId, "19999")),
			).toHaveLength(0);

			// Create targeting an existing private chat by platform target.
			const createdExisting = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic private reminder",
					target: { kind: "private", platformConversationId: "10003" },
					timeZone: "Asia/Shanghai",
					title: "Private reminder",
				},
				group.durableConversationId,
			);
			expect(createdExisting.isError).toBe(false);
			expect(createdExisting.data.targetSessionId).toBe(privateChat.sessionId);
			expect(createdExisting.data.respectQuietHours).toBe(true);
			const existingScheduleId = String(createdExisting.data.scheduleId);
			const stored = await lifecycle.schedules.get(existingScheduleId);
			expect(stored).toEqual(
				expect.objectContaining({
					ownerId: "10002",
					ownerKind: "user",
					source: ADMIN_CHAT_SCHEDULE_SOURCE,
					targetSessionId: privateChat.sessionId,
				}),
			);

			// Create targeting a private chat with no prior session rows.
			const createdNew = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(7_200_000),
					prompt: "Synthetic new peer reminder",
					target: { kind: "private", platformConversationId: "10009" },
					timeZone: "UTC",
					title: "New peer reminder",
				},
				group.durableConversationId,
			);
			expect(createdNew.isError).toBe(false);
			const newPeerSessionId = String(createdNew.data.targetSessionId);
			expect(newPeerSessionId).not.toBe(group.sessionId);
			const [newPeerChat] = await database
				.select()
				.from(chatObjects)
				.where(eq(chatObjects.platformConversationId, "10009"));
			expect(newPeerChat?.kind).toBe("private");
			expect(newPeerChat?.channelId).toBe("onebot");

			// List for a specific target that does not exist creates no rows.
			const emptyList = await invokeScheduleTool(
				extension,
				"schedule_list",
				{ target: { kind: "private", platformConversationId: "18888" } },
				group.durableConversationId,
			);
			expect(emptyList.isError).toBe(false);
			expect(emptyList.data.schedules).toEqual([]);
			expect(
				await database
					.select()
					.from(chatObjects)
					.where(eq(chatObjects.platformConversationId, "18888")),
			).toHaveLength(0);

			// List by targetSessionId and all=true; IM admin only sees same-channel IM chats.
			const targetedList = await invokeScheduleTool(
				extension,
				"schedule_list",
				{ targetSessionId: privateChat.sessionId },
				group.durableConversationId,
			);
			expect(targetedList.isError).toBe(false);
			expect((targetedList.data.schedules as { id: string }[]).map((row) => row.id)).toEqual([
				existingScheduleId,
			]);

			const allList = await invokeScheduleTool(
				extension,
				"schedule_list",
				{ all: true },
				group.durableConversationId,
			);
			expect(allList.isError).toBe(false);
			const allIds = (allList.data.schedules as { id: string }[]).map((row) => row.id);
			expect(allIds).toContain(existingScheduleId);
			expect(allIds).toContain(String(createdNew.data.scheduleId));
			expect(allIds).not.toContain(webuiSchedule.id);
			expect(allIds).not.toContain(otherChannelSchedule.id);

			// Get, update, and verify execution lands in the private chat transcript.
			const fetched = await invokeScheduleTool(
				extension,
				"schedule_get",
				{ scheduleId: existingScheduleId },
				group.durableConversationId,
			);
			expect(fetched.isError).toBe(false);
			const updated = await invokeScheduleTool(
				extension,
				"schedule_update",
				{ prompt: "Synthetic updated private reminder", scheduleId: existingScheduleId },
				group.durableConversationId,
			);
			expect(updated.isError).toBe(false);

			await lifecycle.schedules.runNow(existingScheduleId);
			await Bun.sleep(100);
			const privateMessages = await database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, privateChat.sessionId));
			expect(
				privateMessages.some((row) => row.contentText === "Synthetic updated private reminder"),
			).toBe(true);
			const groupMessages = await database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, group.sessionId));
			expect(
				groupMessages.some((row) => row.contentText === "Synthetic updated private reminder"),
			).toBe(false);

			// Cancel the cross-session schedule from the group chat.
			const cancelled = await invokeScheduleTool(
				extension,
				"schedule_cancel",
				{ scheduleId: String(createdNew.data.scheduleId) },
				group.durableConversationId,
			);
			expect(cancelled.isError).toBe(false);
			expect(cancelled.data.status).toBe("cancelled");
		} finally {
			settleTurn(lifecycle, group.durableConversationId, reqId);
		}
	});

	test("IM admin can inspect and cancel WebUI-created IM schedules but cannot edit them or cross surfaces/channels/admins", async () => {
		const { extension, lifecycle } = await createHarness();
		await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["10002", "10005"] });
		const group = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "group",
			platformConversationId: "20001",
			title: "Synthetic Group",
		});
		const webui = await seedSession(lifecycle, {
			channelId: null,
			kind: "webui",
			title: "Synthetic WebUI",
		});
		const workspace = await seedSession(lifecycle, {
			channelId: null,
			kind: "workspace",
			title: "Synthetic Workspace",
		});
		const otherChannel = await seedSession(lifecycle, {
			channelId: "other-channel",
			kind: "private",
			platformConversationId: "10008",
			title: "Synthetic Other Channel",
		});

		const webuiOwnedInGroup = await lifecycle.schedules.create({
			actionKind: "agent_turn",
			ownerId: "webui-admin",
			ownerIsAdmin: true,
			ownerKind: "user",
			prompt: "Synthetic operator schedule",
			recurrence: { at: futureIso(), kind: "once" },
			source: "webui",
			targetSessionId: group.sessionId,
			timeZone: "UTC",
			title: "WebUI operator schedule",
		});
		const otherAdminSchedule = await lifecycle.schedules.create({
			actionKind: "agent_turn",
			ownerId: "10005",
			ownerIsAdmin: true,
			ownerKind: "user",
			prompt: "Synthetic other admin schedule",
			recurrence: { at: futureIso(), kind: "once" },
			source: ADMIN_CHAT_SCHEDULE_SOURCE,
			targetSessionId: group.sessionId,
			timeZone: "UTC",
			title: "Other admin schedule",
		});

		const reqId = bindTurn(lifecycle, {
			durableConversationId: group.durableConversationId,
			senderExternalId: "10002",
		});
		try {
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_get",
						{ scheduleId: webuiOwnedInGroup.id },
						group.durableConversationId,
					)
				).isError,
			).toBe(false);
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_update",
						{ prompt: "Tampered", scheduleId: webuiOwnedInGroup.id },
						group.durableConversationId,
					)
				).isError,
			).toBe(true);
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_cancel",
						{ scheduleId: webuiOwnedInGroup.id },
						group.durableConversationId,
					)
				).isError,
			).toBe(false);
			expect((await lifecycle.schedules.get(webuiOwnedInGroup.id))?.status).toBe("cancelled");

			// Another IM admin's schedule stays protected.
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_cancel",
						{ scheduleId: otherAdminSchedule.id },
						group.durableConversationId,
					)
				).isError,
			).toBe(true);

			// Surface and channel isolation for IM admin.
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_create",
						{ at: futureIso(), prompt: "x", targetSessionId: webui.sessionId },
						group.durableConversationId,
					)
				).data.error,
			).toContain("cross_surface_denied");
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_create",
						{ at: futureIso(), prompt: "x", targetSessionId: workspace.sessionId },
						group.durableConversationId,
					)
				).data.error,
			).toContain("cross_surface_denied");
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_create",
						{ at: futureIso(), prompt: "x", targetSessionId: otherChannel.sessionId },
						group.durableConversationId,
					)
				).data.error,
			).toContain("cross_channel_denied");
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_create",
						{
							at: futureIso(),
							prompt: "x",
							target: {
								channelId: "other-channel",
								kind: "private",
								platformConversationId: "10008",
							},
						},
						group.durableConversationId,
					)
				).data.error,
			).toContain("cross_channel_denied");
		} finally {
			settleTurn(lifecycle, group.durableConversationId, reqId);
		}
	});

	test("non-admin and tainted turns are denied cross-session access with no side effects, while same-session target works", async () => {
		const { database, extension, lifecycle } = await createHarness();
		await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["10002"] });
		const group = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "group",
			platformConversationId: "20001",
			title: "Synthetic Group",
		});
		const privateChat = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "private",
			platformConversationId: "10003",
			title: "Synthetic Member",
		});
		const privateSchedule = await lifecycle.schedules.create({
			actionKind: "agent_turn",
			ownerId: "agent",
			ownerKind: "agent",
			prompt: "Synthetic private schedule",
			recurrence: { at: futureIso(), kind: "once" },
			source: "chat-tool",
			targetSessionId: privateChat.sessionId,
			timeZone: "UTC",
			title: "Private schedule",
		});

		const memberReq = bindTurn(lifecycle, {
			durableConversationId: group.durableConversationId,
			senderExternalId: "10003",
		});
		try {
			const createOther = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic unauthorized",
					target: { kind: "private", platformConversationId: "10077" },
				},
				group.durableConversationId,
			);
			expect(createOther.isError).toBe(true);
			expect(String(createOther.data.error)).toContain("admin_required");
			expect(
				await database
					.select()
					.from(chatObjects)
					.where(eq(chatObjects.platformConversationId, "10077")),
			).toHaveLength(0);

			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_list",
						{ all: true },
						group.durableConversationId,
					)
				).isError,
			).toBe(true);
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_list",
						{ targetSessionId: privateChat.sessionId },
						group.durableConversationId,
					)
				).isError,
			).toBe(true);
			expect(
				(
					await invokeScheduleTool(
						extension,
						"schedule_cancel",
						{ scheduleId: privateSchedule.id },
						group.durableConversationId,
					)
				).isError,
			).toBe(true);

			// Echoing the current session still succeeds for ordinary users.
			const sameSession = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic same group reminder",
					target: { kind: "group", platformConversationId: "20001" },
				},
				group.durableConversationId,
			);
			expect(sameSession.isError).toBe(false);
			expect(sameSession.data.targetSessionId).toBe(group.sessionId);

			const audits = await database.select().from(auditLog);
			expect(
				audits.some(
					(row) => row.action === "schedule-tool.schedule_create" && row.result === "denied",
				),
			).toBe(true);
		} finally {
			settleTurn(lifecycle, group.durableConversationId, memberReq);
		}

		// Mixed-steer turn combining admin + non-admin fails closed.
		const adminReq = bindTurn(lifecycle, {
			durableConversationId: group.durableConversationId,
			senderExternalId: "10002",
		});
		const steerReq = bindTurn(lifecycle, {
			durableConversationId: group.durableConversationId,
			senderExternalId: "10003",
			whenBusy: "steer",
		});
		try {
			const tainted = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic mixed steer",
					targetSessionId: privateChat.sessionId,
				},
				group.durableConversationId,
			);
			expect(tainted.isError).toBe(true);
			expect(String(tainted.data.error)).toContain("admin_required");
		} finally {
			settleTurn(lifecycle, group.durableConversationId, steerReq);
			settleTurn(lifecycle, group.durableConversationId, adminReq);
		}
	});

	test("WebUI admin can schedule across private and workspace sessions, while system turns in WebUI fail closed", async () => {
		const { extension, lifecycle } = await createHarness();
		const webui = await seedSession(lifecycle, {
			channelId: null,
			kind: "webui",
			title: "Synthetic WebUI",
		});
		const privateChat = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "private",
			platformConversationId: "10003",
			title: "Synthetic Member",
		});
		const workspace = await seedSession(lifecycle, {
			channelId: null,
			kind: "workspace",
			title: "Synthetic Workspace",
		});

		const archivedChat = await seedSession(lifecycle, {
			channelId: "onebot",
			kind: "private",
			platformConversationId: "10099",
			status: "archived",
			title: "Archived Member",
		});

		const webuiReq = bindTurn(lifecycle, {
			durableConversationId: webui.durableConversationId,
			senderExternalId: "webui-admin",
		});
		try {
			const privateCreated = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic webui->private reminder",
					target: { kind: "private", platformConversationId: "10003" },
				},
				webui.durableConversationId,
			);
			expect(privateCreated.isError).toBe(false);
			expect(privateCreated.data.targetSessionId).toBe(privateChat.sessionId);
			expect((await lifecycle.schedules.get(String(privateCreated.data.scheduleId)))?.source).toBe(
				"webui",
			);

			const workspaceCreated = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic webui->workspace turn",
					targetSessionId: workspace.sessionId,
				},
				webui.durableConversationId,
			);
			expect(workspaceCreated.isError).toBe(false);
			expect(
				(await lifecycle.schedules.get(String(workspaceCreated.data.scheduleId)))?.actionKind,
			).toBe("workspace_turn");

			const archivedRejected = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic archived target",
					target: {
						channelId: "onebot",
						kind: "private",
						platformConversationId: "10099",
					},
				},
				webui.durableConversationId,
			);
			expect(archivedRejected.isError).toBe(true);
			expect(String(archivedRejected.data.error)).toContain("archived");
			expect(archivedChat.sessionId.length).toBeGreaterThan(0);
		} finally {
			settleTurn(lifecycle, webui.durableConversationId, webuiReq);
		}

		// A host system turn inside WebUI has no human sender and must not acquire admin authority.
		const sysReq = bindTurn(lifecycle, {
			durableConversationId: webui.durableConversationId,
			requestId: `resume-hook-${randomUUID()}`,
			senderExternalId: "tsukaima-system",
		});
		try {
			const denied = await invokeScheduleTool(
				extension,
				"schedule_create",
				{
					at: futureIso(),
					prompt: "Synthetic system escalation attempt",
					targetSessionId: privateChat.sessionId,
				},
				webui.durableConversationId,
			);
			expect(denied.isError).toBe(true);
			expect(String(denied.data.error)).toContain("admin_required");
		} finally {
			settleTurn(lifecycle, webui.durableConversationId, sysReq);
		}
	});
});
