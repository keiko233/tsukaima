import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { SKILLS_TURN_CONTEXT_MAX_CHARS, type MessageEnvelope } from "@tsukaima/contracts";
import {
	PiDurableConversationHost,
	createFakeModel,
	type DurableExtension,
	type DurableToolRegistration,
} from "@tsukaima/core";
import {
	chatObjects,
	chatSnapshots,
	conversationMembers,
	conversations,
	memories,
	messages,
	openDomainDatabase,
	migrateDomainDatabase,
	personaBindings,
	personas,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { openDurableStorage } from "@tsukaima/durable";
import {
	ONEBOT_TRANSPORT_FACTORY_BINDING,
	type OneBotTransportFactory,
} from "@tsukaima-plugin/onebot-napcat";
import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logging.ts";
import {
	DrizzleContextProvider,
	type DrizzleContextProviderOptions,
} from "../src/services/context-provider.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { resolveImCallerContext } from "../src/services/im-caller-context.ts";
import type { PluginSettingsStore } from "../src/services/plugin-settings.ts";
import { createPromptTools } from "../src/services/prompt-tools.ts";
import { DEFAULT_PROMPTS } from "../src/services/prompt-defaults.ts";
import { PromptService } from "../src/services/prompts.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

const logger = createLogger({ level: "error", target: "tsukaima::test" });

async function openFixture(): Promise<{ database: TsukaimaDatabase; directory: string }> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-context-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	return { database, directory };
}

function provider(
	database: TsukaimaDatabase | (() => TsukaimaDatabase | undefined),
	overrides: Partial<
		Pick<
			DrizzleContextProviderOptions,
			| "budgetChars"
			| "capabilitySwitches"
			| "memoryTopK"
			| "personaBudgetChars"
			| "renderSystem"
			| "resolveAdminCaller"
			| "skillCatalog"
			| "stickerCaptions"
			| "stickerHints"
			| "stickerPolicy"
			| "timeZone"
			| "turnBudgetChars"
		>
	> = {},
): DrizzleContextProvider {
	return new DrizzleContextProvider({
		database: typeof database === "function" ? database : () => database,
		logger,
		...overrides,
	});
}

const adminContextRequest = (conversationId: string) => ({
	conversationId,
	inputs: [],
	nowMs: Date.now(),
	triggers: [],
});

async function insertMemory(
	database: TsukaimaDatabase,
	row: {
		content?: string;
		conversationId?: string;
		expiresAt?: string;
		id: string;
		importance?: number;
		revokedAt?: string;
		scope: "conversation" | "global" | "persona" | "user";
		subjectUserId?: string;
		summary: string;
	},
): Promise<void> {
	await database.insert(memories).values({
		content: row.content ?? row.summary,
		createdBy: "migration",
		id: row.id,
		kind: "fact",
		scope: row.scope,
		summary: row.summary,
		...(row.conversationId === undefined ? {} : { conversationId: row.conversationId }),
		...(row.expiresAt === undefined ? {} : { expiresAt: row.expiresAt }),
		...(row.importance === undefined ? {} : { importance: row.importance }),
		...(row.revokedAt === undefined ? {} : { revokedAt: row.revokedAt }),
		...(row.subjectUserId === undefined ? {} : { subjectUserId: row.subjectUserId }),
	});
}

async function seedContextFixture(database: TsukaimaDatabase): Promise<void> {
	const now = new Date().toISOString();
	await database.insert(users).values([
		{ id: "user-member", kind: "human" },
		{ id: "user-stranger", kind: "human" },
	]);
	await database.insert(conversations).values([
		{
			durableConversationId: "42",
			id: "session-main",
			kind: "private",
			title: "Main",
			updatedAt: now,
		},
		{
			durableConversationId: "43",
			id: "session-other",
			kind: "private",
			title: "Other",
			updatedAt: now,
		},
		{
			durableConversationId: "44",
			id: "session-free",
			kind: "private",
			title: "Free",
			updatedAt: now,
		},
	]);
	await database.insert(conversationMembers).values({
		conversationId: "session-main",
		role: "member",
		userId: "user-member",
	});
	await database.insert(personas).values([
		{
			behaviorJson: "{}",
			id: "persona-conv",
			isActive: 1,
			name: "Conversation persona",
			promptJson: JSON.stringify("PERSONA-CONVERSATION-BINDING"),
			summary: "conversation-bound persona",
		},
		{
			behaviorJson: "{}",
			id: "persona-global",
			isActive: 1,
			name: "Global persona",
			promptJson: JSON.stringify("PERSONA-GLOBAL-FALLBACK"),
			summary: "global persona",
		},
		{
			behaviorJson: "{}",
			id: "persona-inactive",
			isActive: 0,
			name: "Inactive persona",
			promptJson: JSON.stringify("PERSONA-INACTIVE"),
			summary: "inactive persona",
		},
	]);
	await database.insert(personaBindings).values([
		{
			conversationId: "session-main",
			id: "binding-conversation",
			isActive: 1,
			isGlobal: 0,
			personaId: "persona-conv",
		},
		{
			id: "binding-global",
			isActive: 1,
			isGlobal: 1,
			personaId: "persona-global",
		},
		{
			conversationId: "session-other",
			id: "binding-inactive",
			isActive: 1,
			isGlobal: 0,
			personaId: "persona-inactive",
		},
	]);
	await insertMemory(database, {
		id: "mem-global",
		scope: "global",
		summary: "MARKER-GLOBAL stays everywhere",
	});
	await insertMemory(database, {
		conversationId: "session-main",
		id: "mem-conversation",
		scope: "conversation",
		summary: "MARKER-CONVERSATION local fact",
	});
	await insertMemory(database, {
		conversationId: "session-other",
		id: "mem-other-conversation",
		scope: "conversation",
		summary: "MARKER-OTHER-CONVERSATION must not leak",
	});
	await insertMemory(database, {
		conversationId: "session-main",
		id: "mem-persona",
		scope: "persona",
		summary: "MARKER-PERSONA tone note",
	});
	await insertMemory(database, {
		conversationId: "session-other",
		id: "mem-persona-other",
		scope: "persona",
		summary: "MARKER-PERSONA-OTHER must not leak",
	});
	await insertMemory(database, {
		id: "mem-member",
		scope: "user",
		subjectUserId: "user-member",
		summary: "MARKER-MEMBER preference",
	});
	await insertMemory(database, {
		id: "mem-stranger",
		scope: "user",
		subjectUserId: "user-stranger",
		summary: "MARKER-STRANGER must not leak",
	});
	await insertMemory(database, {
		id: "mem-revoked",
		revokedAt: now,
		scope: "global",
		summary: "MARKER-REVOKED must not leak",
	});
	await insertMemory(database, {
		expiresAt: new Date(Date.now() - 60_000).toISOString(),
		id: "mem-expired",
		scope: "global",
		summary: "MARKER-EXPIRED must not leak",
	});
	await database.insert(messages).values({
		contentText: "I love matcha drinks",
		conversationId: "session-main",
		direction: "inbound",
		id: "message-main-1",
		kind: "onebot-v11",
		occurredAt: now,
		senderUserId: "user-member",
	});
}

describe("DrizzleContextProvider", () => {
	test("handles complete: true persona by omitting renderSystem while injecting memory guidance in renderPolicy", async () => {
		const { database } = await openFixture();
		const policyService = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		const contextProvider = new DrizzleContextProvider({
			database: () => database,
			logger,
			policyService,
			renderSystem: async () => "BASE-CHAT-SYSTEM-PROMPT",
		});

		try {
			const now = new Date().toISOString();
			await database.insert(conversations).values({
				durableConversationId: "conv-complete-durable",
				id: "session-complete",
				kind: "private",
				title: "Complete Persona Session",
				updatedAt: now,
			});

			await database.insert(personas).values({
				behaviorJson: JSON.stringify({ complete: true }),
				id: "persona-complete",
				isActive: 1,
				name: "Complete Persona",
				promptJson: JSON.stringify("FULL COMPLETE SYSTEM PROMPT"),
				summary: "complete persona prompt",
			});

			await database.insert(personaBindings).values({
				conversationId: "session-complete",
				id: "binding-complete",
				isActive: 1,
				isGlobal: 0,
				personaId: "persona-complete",
			});

			// 1. renderSystem is omitted for complete: true personas
			const system = await contextProvider.renderSystem("conv-complete-durable");
			expect(system).toBeUndefined();

			// 2. renderPolicy still renders and includes memory tool guidance when memory is enabled
			const policyText = await contextProvider.renderPolicy("conv-complete-durable");
			expect(policyText).toBeDefined();
			expect(policyText).toContain("You are Complete Persona; stay in character.");
			expect(policyText).toContain("Proactively use memory tools without mentioning them");
			expect(policyText).toContain("[id:...]");

			// 3. When memoryEnabled is false, memory guidance is omitted
			await policyService.update({
				conversationId: "session-complete",
				policy: { memoryEnabled: false },
				scope: "conversation",
			});
			const disabledPolicyText = await contextProvider.renderPolicy("conv-complete-durable");
			expect(disabledPolicyText).toBeDefined();
			expect(disabledPolicyText).not.toContain("Proactively use memory tools");

			// 4. By default includeRuntimeContext is true, so clock and live-replies are included
			const runtimeSections = await contextProvider.renderTurnContext({
				conversationId: "conv-complete-durable",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(runtimeSections.some((section) => section.key === "clock")).toBe(true);
			expect(runtimeSections.some((section) => section.key === "live-replies")).toBe(true);

			// 5. When includeRuntimeContext is false, runtime clock, live-replies, admin/workspace/media hints, and self-tune policy prose are omitted
			await database
				.update(personas)
				.set({
					behaviorJson: JSON.stringify({ complete: true, includeRuntimeContext: false }),
				})
				.where(eq(personas.id, "persona-complete"));
			const quietProvider = new DrizzleContextProvider({
				database: () => database,
				logger,
				mediaGenerationHints: async () => "Media generation models: image-gen-1",
				policyService,
				resolveAdminCaller: async () => true,
				workspaceModelHints: async () => "Workspace models: coding-1",
			});
			const quietPolicyText = await quietProvider.renderPolicy("conv-complete-durable");
			expect(quietPolicyText).toBeDefined();
			expect(quietPolicyText).not.toContain("chat_settings_adjust");
			const quietSections = await quietProvider.renderTurnContext({
				conversationId: "conv-complete-durable",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(quietSections.some((section) => section.key === "clock")).toBe(false);
			expect(quietSections.some((section) => section.key === "live-replies")).toBe(false);
			expect(quietSections.some((section) => section.key === "admin-capabilities")).toBe(false);
			expect(quietSections.some((section) => section.key === "media-generation")).toBe(false);
			expect(quietSections.some((section) => section.key === "workspace-models")).toBe(false);
		} finally {
			database.$client.close();
		}
	});

	test("prefers a conversation persona binding over the global binding", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			const context = provider(database);
			expect(await context.renderPersona("42")).toContain("PERSONA-CONVERSATION-BINDING");
			// Conversation 43 binds an inactive persona: no active version, no fallback.
			expect(await context.renderPersona("43")).toBeUndefined();
			expect(await context.renderPersona("44")).toContain("PERSONA-GLOBAL-FALLBACK");
		} finally {
			database.$client.close();
		}
	});

	test("selects global, conversation, persona, and member memories only", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			const text = await provider(database).renderMemories("42");
			if (text === undefined) throw new Error("Expected memory text");
			expect(text).toContain("MARKER-GLOBAL");
			expect(text).toContain("MARKER-CONVERSATION");
			expect(text).toContain("MARKER-PERSONA");
			expect(text).toContain("MARKER-MEMBER");
			expect(text).not.toContain("MARKER-OTHER-CONVERSATION");
			expect(text).not.toContain("MARKER-PERSONA-OTHER");
			expect(text).not.toContain("MARKER-STRANGER");
			expect(text).not.toContain("MARKER-REVOKED");
			expect(text).not.toContain("MARKER-EXPIRED");
		} finally {
			database.$client.close();
		}
	});

	test("does not surface imported tool output through memory recall", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			await database.insert(messages).values(
				Array.from({ length: 6 }, (_, index) => ({
					contentText: "SYNTHETIC-TOOL-RESULT",
					conversationId: "session-main",
					direction: "outbound" as const,
					id: `imported-tool-${index}`,
					kind: "tool",
					occurredAt: "2099-01-01T00:00:00.000Z",
				})),
			);
			const text = await provider(database).renderMemories("42");
			expect(text).toContain("MARKER-MEMBER");
			expect(text ?? "").not.toContain("SYNTHETIC-TOOL-RESULT");
		} finally {
			database.$client.close();
		}
	});

	test("does not inject shared chat memories into workspace sessions", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			const now = new Date().toISOString();
			await database.insert(conversations).values({
				durableConversationId: "45",
				id: "session-workspace",
				kind: "workspace",
				title: "Workspace",
				updatedAt: now,
			});
			await database.insert(messages).values({
				contentText: "I love matcha drinks",
				conversationId: "session-workspace",
				direction: "inbound",
				id: "message-workspace-1",
				kind: "onebot-v11",
				occurredAt: now,
			});
			const text = await provider(database).renderMemories("45");
			// Workspace sessions are an isolated execution surface: no chat memory section at all.
			expect(text).toBeUndefined();
			expect(text ?? "").not.toContain("MARKER-GLOBAL");
			expect(text ?? "").not.toContain("MARKER-MEMBER");
			expect(text ?? "").not.toContain("MARKER-CONVERSATION");
		} finally {
			database.$client.close();
		}
	});

	test("ranks keyword matches from recent messages above importance alone", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			await insertMemory(database, {
				id: "mem-keyword",
				importance: 0.1,
				scope: "global",
				summary: "MARKER-KEYWORD loves matcha",
			});
			await insertMemory(database, {
				id: "mem-important",
				importance: 0.9,
				scope: "global",
				summary: "MARKER-IMPORTANT unrelated",
			});
			const text = await provider(database, { memoryTopK: 1 }).renderMemories("42");
			if (text === undefined) throw new Error("Expected memory text");
			expect(text).toContain("MARKER-KEYWORD");
			expect(text).not.toContain("MARKER-IMPORTANT");
		} finally {
			database.$client.close();
		}
	});

	test("keeps persona and memory in separate budgets", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			await database.insert(personas).values({
				behaviorJson: "{}",
				id: "persona-long",
				isActive: 1,
				name: "Long persona",
				promptJson: JSON.stringify("P".repeat(600)),
				summary: "long persona",
			});
			await database
				.update(personaBindings)
				.set({ personaId: "persona-long" })
				.where(eq(personaBindings.conversationId, "session-main"));
			const full = provider(database);
			const intactPersona = await full.renderPersona("42");
			expect(intactPersona).toBe("P".repeat(600));
			const tight = provider(database, { budgetChars: 120, personaBudgetChars: 80 });
			const personaText = await tight.renderPersona("42");
			const memoryText = await tight.renderMemories("42");
			if (personaText === undefined || memoryText === undefined) {
				throw new Error("Expected persona and memory text");
			}
			expect(personaText).toContain("truncated");
			expect(personaText.length).toBeLessThanOrEqual(80);
			expect(memoryText).toContain("more not shown");
			expect(memoryText.length).toBeLessThanOrEqual(120);
			expect(personaText.length + memoryText.length).toBeLessThanOrEqual(200);
		} finally {
			database.$client.close();
		}
	});

	test("bounds ready-to-copy sticker captions to three and respects the turn budget", async () => {
		const { database } = await openFixture();
		try {
			await database.insert(conversations).values({
				durableConversationId: "sticker-hints",
				id: "session-sticker-hints",
				kind: "private",
				title: "Sticker hints",
				updatedAt: new Date().toISOString(),
			});
			const captions = ["开心", "难过", "点赞", "不要出现", "[" + "长".repeat(80) + "]", "开心"];
			const sections = await provider(database, {
				stickerCaptions: async () => captions,
				turnBudgetChars: 400,
			}).renderTurnContext({
				conversationId: "sticker-hints",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const stickerSection = sections.find((section) => section.key === "stickers");
			expect(stickerSection).toBeDefined();
			const markerLines = (stickerSection?.text ?? "")
				.split("\n")
				.filter((line) => line.startsWith("- "));
			expect(markerLines).toHaveLength(3);
			expect(stickerSection?.text).toContain("- 开心");
			expect(stickerSection?.text).not.toContain("不要出现");
			expect(stickerSection?.text.length ?? 0).toBeLessThanOrEqual(400);

			const tight = await provider(database, {
				stickerCaptions: async () => captions,
				turnBudgetChars: 40,
			}).renderTurnContext({
				conversationId: "sticker-hints",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(tight.find((section) => section.key === "stickers")).toBeUndefined();
		} finally {
			database.$client.close();
		}
	});

	test("renders sticker packs overview alongside ready-to-copy captions in turn context", async () => {
		const { database } = await openFixture();
		try {
			await database.insert(conversations).values({
				durableConversationId: "sticker-hints-packs",
				id: "session-sticker-hints-packs",
				kind: "private",
				title: "Sticker hints packs",
				updatedAt: new Date().toISOString(),
			});
			const context = provider(database, {
				stickerHints: async () => ({
					captions: ["开心", "点赞"],
					packs: [
						{ itemCount: 120, name: "Alpha Pack" },
						{ itemCount: 59, name: "Beta Pack" },
					],
				}),
				turnBudgetChars: 500,
			});
			const sections = await context.renderTurnContext({
				conversationId: "sticker-hints-packs",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const stickerSection = sections.find((section) => section.key === "stickers");
			expect(stickerSection).toBeDefined();
			expect(stickerSection?.text).toContain(
				"Available sticker packs: Alpha Pack (120), Beta Pack (59)",
			);
			expect(stickerSection?.text).toContain("- 开心");
			expect(stickerSection?.text).toContain("- 点赞");

			// Test when only packs are available without captions
			const packsOnlyContext = provider(database, {
				stickerHints: async () => ({
					packs: [{ itemCount: 42, name: "Solo Pack" }],
				}),
				turnBudgetChars: 500,
			});
			const packsOnlySections = await packsOnlyContext.renderTurnContext({
				conversationId: "sticker-hints-packs",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const packsOnlySection = packsOnlySections.find((section) => section.key === "stickers");
			expect(packsOnlySection).toBeDefined();
			expect(packsOnlySection?.text).toBe("Available sticker packs: Solo Pack (42)");
			expect(packsOnlySection?.text).not.toContain("Sticker captions");

			// Test budget-exempt sticker prompt rendering even when remaining budget is tight
			const promptText = "Before finalizing a reply, consider whether a sticker fits the reaction.";
			const promptedSections = await provider(database, {
				stickerHints: async () => ({
					captions: ["开心"],
					packs: [{ itemCount: 10, name: "Prompt Pack" }],
					prompt: promptText,
				}),
				turnBudgetChars: 20,
			}).renderTurnContext({
				conversationId: "sticker-hints-packs",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const promptedSection = promptedSections.find((section) => section.key === "stickers");
			expect(promptedSection).toBeDefined();
			expect(promptedSection?.text).toBe(promptText);

			const fullPromptedSections = await provider(database, {
				stickerHints: async () => ({
					captions: ["开心"],
					packs: [{ itemCount: 10, name: "Prompt Pack" }],
					prompt: promptText,
				}),
				turnBudgetChars: 500,
			}).renderTurnContext({
				conversationId: "sticker-hints-packs",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const fullPromptedSection = fullPromptedSections.find(
				(section) => section.key === "stickers",
			);
			expect(fullPromptedSection?.text).toContain(promptText);
			expect(fullPromptedSection?.text).toContain("Available sticker packs: Prompt Pack (10)");
			expect(fullPromptedSection?.text).toContain("- 开心");
		} finally {
			database.$client.close();
		}
	});

	test("renders a budget-exempt Agent Skills catalog per execution surface", async () => {
		const { database } = await openFixture();
		try {
			await database.insert(conversations).values([
				{
					durableConversationId: "skills-chat",
					id: "session-skills-chat",
					kind: "private",
					title: "Skills chat",
					updatedAt: new Date().toISOString(),
				},
				{
					durableConversationId: "skills-workspace",
					id: "session-skills-workspace",
					kind: "workspace",
					title: "Skills workspace",
					updatedAt: new Date().toISOString(),
				},
			]);
			const surfaces: string[] = [];
			const adminFlags: boolean[] = [];
			const chatSections = await provider(database, {
				resolveAdminCaller: async () => false,
				skillCatalog: async (surface, isAdmin) => {
					surfaces.push(surface);
					adminFlags.push(isAdmin);
					return "<chat-skill-catalog>";
				},
				turnBudgetChars: 1,
			}).renderTurnContext({
				conversationId: "skills-chat",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(surfaces).toEqual(["chat"]);
			expect(adminFlags).toEqual([false]);
			expect(chatSections.find((section) => section.key === "skills")?.text).toBe(
				"<chat-skill-catalog>",
			);

			const workspaceSections = await provider(database, {
				skillCatalog: async (surface, isAdmin) => {
					surfaces.push(surface);
					adminFlags.push(isAdmin);
					return "x".repeat(SKILLS_TURN_CONTEXT_MAX_CHARS + 50);
				},
			}).renderTurnContext({
				conversationId: "skills-workspace",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(surfaces).toEqual(["chat", "workspace"]);
			expect(adminFlags).toEqual([false, true]);
			expect(workspaceSections.find((section) => section.key === "skills")?.text.length).toBe(
				SKILLS_TURN_CONTEXT_MAX_CHARS,
			);

			const failed = await provider(database, {
				skillCatalog: async () => {
					throw new Error("synthetic catalog failure");
				},
			}).renderTurnContext({
				conversationId: "skills-chat",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(failed.find((section) => section.key === "skills")).toBeUndefined();
		} finally {
			database.$client.close();
		}
	});

	test("injects admin capabilities only for an authenticated administrator speaker", async () => {
		const { database } = await openFixture();
		try {
			await database.insert(conversations).values([
				{
					durableConversationId: "admin-webui",
					id: "session-admin-webui",
					kind: "webui",
					title: "Admin WebUI",
				},
				{
					durableConversationId: "admin-im",
					id: "session-admin-im",
					kind: "private",
					title: "Admin IM",
				},
				{
					durableConversationId: "admin-im-member",
					id: "session-admin-im-member",
					kind: "group",
					title: "Member IM",
				},
			]);
			const adminSections = await provider(database, {
				// A one-character budget proves the section is budget-exempt.
				resolveAdminCaller: async (conversationId) =>
					conversationId === "admin-webui" || conversationId === "admin-im",
				turnBudgetChars: 1,
			}).renderTurnContext(adminContextRequest("admin-webui"));
			const admin = adminSections.find((section) => section.key === "admin-capabilities");
			expect(admin?.text).toContain("authenticated administrator");
			expect(admin?.text).toContain("admin_exec");
			expect(admin?.text).toContain("skill_install");
			expect(admin?.text).toContain("mcp_install");
			expect(admin?.text).toContain("prompt_update");
			expect(admin?.text).toContain("Settings & config: settings_get, settings_update");
			expect(admin?.text).toContain("plugin_configure");
			expect(admin?.text).toContain("persona_manage");
			expect(admin?.text).toContain("tool_search");
			expect(admin?.text).toContain("TSUKAIMA_DATA_DIR");
			expect(admin?.text).toContain("skills/<name>/");
			expect(admin?.text).toContain("mcp/<name>/");

			const imAdmin = await provider(database, {
				resolveAdminCaller: async (conversationId) => conversationId === "admin-im",
			}).renderTurnContext(adminContextRequest("admin-im"));
			expect(imAdmin.find((section) => section.key === "admin-capabilities")).toBeDefined();

			const member = await provider(database, {
				resolveAdminCaller: async (conversationId) => conversationId === "admin-im",
			}).renderTurnContext(adminContextRequest("admin-im-member"));
			expect(member.find((section) => section.key === "admin-capabilities")).toBeUndefined();

			const unavailable = await provider(database, {
				resolveAdminCaller: async () => {
					throw new Error("synthetic admin lookup failure");
				},
			}).renderTurnContext(adminContextRequest("admin-webui"));
			expect(unavailable.find((section) => section.key === "admin-capabilities")).toBeUndefined();
		} finally {
			database.$client.close();
		}
	});

	test("injects private chat history and recalls from the latest input before its row exists", async () => {
		const { database } = await openFixture();
		try {
			await seedContextFixture(database);
			await insertMemory(database, {
				id: "matching-new-input",
				importance: 0.1,
				scope: "global",
				summary: "The zebrafalcon project uses a blue marker.",
			});
			await insertMemory(database, {
				id: "unrelated-input",
				importance: 1,
				scope: "global",
				summary: "An unrelated high priority observation.",
			});
			const sections = await provider(database, { memoryTopK: 1 }).renderTurnContext({
				conversationId: "42",
				inputs: [{ envelopeId: "not-yet-in-transcript", text: "zebrafalcon project" }],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(sections.find((section) => section.key === "observation")?.text).toContain("matcha");
			expect(sections.find((section) => section.key === "memories")?.text).toContain("blue marker");
		} finally {
			database.$client.close();
		}
	});

	test("degrades to undefined without a database or when the database fails", async () => {
		const missing = provider(() => undefined);
		expect(await missing.renderPersona("42")).toBeUndefined();
		expect(await missing.renderMemories("42")).toBeUndefined();
		const broken = provider(() => {
			throw new Error("database exploded");
		});
		expect(await broken.renderPersona("42")).toBeUndefined();
		expect(await broken.renderMemories("42")).toBeUndefined();
	});
});

const envelope = (id: string, text: string): MessageEnvelope => ({
	channelId: "onebot",
	channelKind: "onebot-v11",
	conversationKey: { kind: "private", peerId: "user-1" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Tester", id: "user-1", platformId: "user-1" },
	source: { messageId: id, timestampMs: Date.now() },
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(40);
	}
	throw new Error("Timed out waiting for condition");
}

test("injects a dynamic style avoid-list and rhythm nudge into ephemeral turn context", async () => {
	const { database } = await openFixture();
	const now = Date.UTC(2026, 0, 1, 12, 0);
	await database.insert(conversations).values({
		durableConversationId: "durable-style",
		id: "session-style",
		kind: "private",
		title: "Style chat",
	});
	for (let index = 0; index < 4; index += 1) {
		await database.insert(messages).values({
			contentText: `说实话\n第${index + 1}句`,
			conversationId: "session-style",
			direction: "outbound",
			id: `style-reply-${index}`,
			kind: "onebot-v11",
			occurredAt: new Date(now - (4 - index) * 60_000).toISOString(),
		});
	}
	const policyService = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	await policyService.update({
		conversationId: "session-style",
		policy: { humanization: { rhythmVarietyEnabled: true } },
		scope: "conversation",
	});
	const context = provider(database);
	const sections = await context.renderTurnContext({
		conversationId: "durable-style",
		inputs: [],
		nowMs: now,
		triggers: [],
	});
	const style = sections.find((section) => section.key === "style-avoid");
	const rhythm = sections.find((section) => section.key === "rhythm-nudge");
	expect(style?.text).toContain("Style note");
	expect(style?.text).toContain("说实话");
	expect(rhythm?.text).toContain("Rhythm note");
	expect(rhythm?.text).toContain("2 messages");
});

test("reads anti-repetition and rhythm history across sibling daily sessions", async () => {
	const { database } = await openFixture();
	const now = Date.UTC(2026, 0, 2, 12, 0);
	await database.insert(chatObjects).values({
		id: "chat-obj-sibling",
		kind: "private",
		title: "Synthetic daily chat",
	});
	await database.insert(conversations).values([
		{
			chatObjectId: "chat-obj-sibling",
			durableConversationId: "durable-sibling-day-1",
			id: "session-sibling-day-1",
			isReceiving: 0,
			kind: "private",
			title: "2026-01-01",
			updatedAt: new Date(now - 86_400_000).toISOString(),
		},
		{
			chatObjectId: "chat-obj-sibling",
			durableConversationId: "durable-sibling-day-2",
			id: "session-sibling-day-2",
			isReceiving: 1,
			kind: "private",
			title: "2026-01-02",
			updatedAt: new Date(now).toISOString(),
		},
	]);
	for (let index = 0; index < 3; index += 1) {
		await database.insert(messages).values({
			contentText: `说实话\n第${index + 1}句`,
			conversationId: "session-sibling-day-1",
			direction: "outbound",
			id: `sibling-reply-${index}`,
			kind: "onebot-v11",
			occurredAt: new Date(now - (4 - index) * 60_000).toISOString(),
		});
	}
	await database.insert(messages).values({
		contentText: "说实话\n今天这句",
		conversationId: "session-sibling-day-2",
		direction: "outbound",
		id: "sibling-reply-current",
		kind: "onebot-v11",
		occurredAt: new Date(now - 30_000).toISOString(),
	});
	const policyService = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	await policyService.update({
		conversationId: "session-sibling-day-2",
		policy: { humanization: { rhythmVarietyEnabled: true } },
		scope: "conversation",
	});
	const sections = await provider(database).renderTurnContext({
		conversationId: "durable-sibling-day-2",
		inputs: [],
		nowMs: now,
		triggers: [],
	});
	const style = sections.find((section) => section.key === "style-avoid")?.text ?? "";
	const rhythm = sections.find((section) => section.key === "rhythm-nudge")?.text ?? "";
	expect(style).toContain("说实话");
	expect(rhythm).toContain("Rhythm note");
	expect(rhythm).toContain("2 messages");
	const context = provider(database);
	expect(await context.checkRepetitionRewrite("durable-sibling-day-2", "嗯\n好")).toMatchObject({
		reason: "rhythm",
		rewrite: true,
	});
	expect(await context.checkRepetitionRewrite("durable-sibling-day-2", "嗯")).toMatchObject({
		rewrite: false,
	});
	await policyService.update({
		conversationId: "session-sibling-day-2",
		policy: {
			humanization: { repetitionRewriteEnabled: true, rhythmVarietyEnabled: false },
		},
		scope: "conversation",
	});
	expect(
		await provider(database).checkRepetitionRewrite("durable-sibling-day-2", "嗯\n好"),
	).toMatchObject({
		reason: "rhythm",
		rewrite: true,
	});
});

test("renders clock, observation, and cross-session times in the configured zone", async () => {
	const { database } = await openFixture();
	const now = Date.UTC(2026, 0, 1, 16, 30);
	await database.insert(users).values({
		displayName: "Tester",
		id: "user-tz-1",
		kind: "human",
	});
	await database.insert(conversations).values([
		{
			durableConversationId: "durable-tz-current",
			id: "session-tz-current",
			kind: "private",
			title: "Synthetic current chat",
		},
		{
			durableConversationId: "durable-tz-other",
			id: "session-tz-other",
			kind: "private",
			title: "Synthetic other chat",
		},
	]);
	await database.insert(messages).values([
		{
			contentText: "EARLIER-TZ",
			conversationId: "session-tz-current",
			direction: "inbound",
			id: "message-tz-earlier",
			kind: "onebot-v11",
			occurredAt: new Date(now - 90_000).toISOString(),
			senderDisplayName: "Tester",
			senderExternalId: "user-tz-1",
			senderUserId: "user-tz-1",
		},
		{
			contentText: "CURRENT-TZ",
			conversationId: "session-tz-current",
			direction: "inbound",
			id: "message-tz-current",
			kind: "onebot-v11",
			occurredAt: new Date(now - 30_000).toISOString(),
			platformMessageId: "current-tz",
			senderDisplayName: "Tester",
			senderExternalId: "user-tz-1",
			senderUserId: "user-tz-1",
		},
		{
			contentText: "OTHER-CHAT-TZ",
			conversationId: "session-tz-other",
			direction: "inbound",
			id: "message-tz-other",
			kind: "onebot-v11",
			occurredAt: new Date(now - 5 * 60_000).toISOString(),
			senderDisplayName: "Tester",
			senderExternalId: "user-tz-1",
			senderUserId: "user-tz-1",
		},
	]);
	const sections = await provider(database, { timeZone: "Asia/Taipei" }).renderTurnContext({
		conversationId: "durable-tz-current",
		inputs: [{ envelopeId: "current-tz", text: "CURRENT-TZ" }],
		nowMs: now,
		triggers: [],
	});
	expect(sections.find((section) => section.key === "clock")?.text).toBe(
		"Local time: 2026-01-02 00:30 Friday (Asia/Taipei, UTC+08:00)",
	);
	expect(sections.find((section) => section.key === "observation")?.text).toContain(
		"[00:28] Tester(user-tz-1): EARLIER-TZ",
	);
	expect(sections.find((section) => section.key === "cross-session")?.text).toContain(
		"2026-01-02 00:25 Friday",
	);
});

describe("context injection end to end", () => {
	test("puts configured system, persona, and memory text into the live model request", async () => {
		const { database, directory } = await openFixture();
		const storage = await openDurableStorage(join(directory, "durable.sqlite"));
		const model = createFakeModel({ responses: ["ok"] });
		const captured: string[] = [];
		const originalStream = model.models.streamSimple.bind(model.models);
		model.models.streamSimple = (target, context, options) => {
			captured.push(JSON.stringify(context));
			return originalStream(target, context, options);
		};
		const prompts = new PromptService(
			() => database,
			async () => {},
		);
		const host = new PiDurableConversationHost({
			contextProvider: provider(database, { renderSystem: (id) => prompts.renderSystem(id) }),
			model,
			policy: { maxMessages: 20, windowMs: 20 },
			storage,
		});
		try {
			await prompts.update(
				{ key: "chat-system", expectedOverride: null, override: "E2E-SYSTEM-MARKER" },
				"user",
			);
			await prompts.update(
				{ key: "coding-system", expectedOverride: null, override: "E2E-CODING-MARKER" },
				"user",
			);
			const durableConversationId = await host.createConversation();
			await database.insert(conversations).values({
				durableConversationId,
				id: "session-e2e",
				kind: "webui",
				title: "E2E",
			});
			await database.insert(personas).values({
				behaviorJson: "{}",
				id: "persona-e2e",
				isActive: 1,
				name: "E2E persona",
				promptJson: JSON.stringify("E2E-PERSONA-MARKER"),
				summary: "e2e persona",
			});
			await database.insert(personaBindings).values({
				conversationId: "session-e2e",
				id: "binding-e2e",
				isActive: 1,
				isGlobal: 0,
				personaId: "persona-e2e",
			});
			await insertMemory(database, {
				id: "mem-e2e",
				scope: "global",
				summary: "E2E-MEMORY-MARKER",
			});
			await host.append({
				conversationId: durableConversationId,
				envelope: envelope("message-e2e", "hello"),
				submittedAtMs: Date.now(),
			});
			const request = await waitFor(() =>
				captured.find(
					(entry) => entry.includes("E2E-PERSONA-MARKER") && entry.includes("E2E-MEMORY-MARKER"),
				),
			);
			expect(request).toContain("E2E-PERSONA-MARKER");
			expect(request).toContain("E2E-MEMORY-MARKER");
			expect(request).toContain("E2E-SYSTEM-MARKER");
			expect(request).not.toContain("E2E-CODING-MARKER");
		} finally {
			await host.close();
			database.$client.close();
		}
	});

	test("prompt tools enforce access before saving shared instructions", async () => {
		const { database } = await openFixture();
		try {
			database
				.insert(conversations)
				.values([
					{ id: "prompt-webui", kind: "webui", durableConversationId: "101" },
					{ id: "prompt-im", kind: "private", durableConversationId: "102" },
					{ id: "prompt-workspace", kind: "workspace", durableConversationId: "103" },
				])
				.run();
			const prompts = new PromptService(
				() => database,
				async () => {},
			);
			const policy = new ConversationPolicyService({
				database: () => database,
				host: () => undefined,
				logger,
			});
			expect(prompts.agentAccess()).toBe(true);
			const update = createPromptTools(prompts, policy).tools?.find(
				({ name }) => name === "prompt_update",
			);
			if (update === undefined) throw new Error("Prompt update tool is missing");
			const run = (conversationId: number, override: string) =>
				update.execute(
					{ key: "coding-system", expectedOverride: null, override },
					{ conversationId } as Parameters<DurableToolRegistration["execute"]>[1],
					{} as Parameters<DurableToolRegistration["execute"]>[2],
				);
			await prompts.setAgentAccess(false);
			expect((await run(101, "Disabled write")).isError).toBe(true);
			await prompts.setAgentAccess(true);
			expect((await run(102, "IM write")).isError).toBe(true);
			expect((await run(103, "Workspace without coding access")).isError).toBe(true);
			await policy.update({
				conversationId: "prompt-workspace",
				scope: "conversation",
				policy: { capabilities: ["coding"] },
			});
			expect((await run(101, "Coding instructions")).isError).toBeUndefined();
			expect(await prompts.renderSystem("103")).toBe("Coding instructions");
			expect(await prompts.renderSystem("101")).toBe(DEFAULT_PROMPTS["chat-system"]);
			expect(
				(
					await update.execute(
						{
							key: "coding-system",
							expectedOverride: "Coding instructions",
							override: "Updated by workspace",
						},
						{ conversationId: 103 } as Parameters<DurableToolRegistration["execute"]>[1],
						{} as Parameters<DurableToolRegistration["execute"]>[2],
					)
				).isError,
			).toBeUndefined();
			expect(await prompts.renderSystem("103")).toBe("Updated by workspace");
			await prompts.setAgentAccess(false);
			expect(prompts.agentAccess()).toBe(false);
			expect((await run(101, "Revoked write")).isError).toBe(true);
		} finally {
			database.$client.close();
		}
	});
	test("prompt tools allow verified IM admins and deny non-admin or synthetic callers", async () => {
		const { database } = await openFixture();
		try {
			await database
				.insert(conversations)
				.values([
					{ durableConversationId: "201", id: "prompt-webui-2", kind: "webui" },
					{ durableConversationId: "202", id: "prompt-im-admin", kind: "private" },
					{ durableConversationId: "203", id: "prompt-group-admin", kind: "group" },
					{ durableConversationId: "204", id: "prompt-im-member", kind: "private" },
					{ durableConversationId: "205", id: "prompt-group-member", kind: "group" },
					{ durableConversationId: "206", id: "prompt-task", kind: "task" },
				])
				.run();
			const prompts = new PromptService(
				() => database,
				async () => {},
			);
			const policy = new ConversationPolicyService({
				database: () => database,
				host: () => undefined,
				logger,
			});
			const settings = {
				read: async () => ({ adminUsers: ["10002"] }),
			} as unknown as PluginSettingsStore;
			const boundSender: Record<string, string | undefined> = {
				202: "10002",
				203: "10002",
				204: "10003",
				205: "10003",
				206: "10002",
			};
			const extensions = createPromptTools(prompts, policy, {
				authorize: async (durableConversationId, _toolName) => {
					const caller = await resolveImCallerContext({
						conversationId: durableConversationId,
						database,
						overrides: { turnBoundSender: boundSender[durableConversationId] },
						settings,
					});
					if (caller.chatKind === "webui") return { allowed: true };
					if (
						(caller.chatKind === "private" || caller.chatKind === "group") &&
						caller.isAdmin === true &&
						caller.senderPlatformId !== undefined
					) {
						return { allowed: true };
					}
					return { allowed: false, reason: "prompt_tool_access_denied" };
				},
			});
			const list = extensions.tools?.find(({ name }) => name === "prompt_list");
			if (list === undefined) throw new Error("Prompt list tool is missing");
			const run = (conversationId: number) =>
				list.execute(
					{},
					{ conversationId } as Parameters<DurableToolRegistration["execute"]>[1],
					{} as Parameters<DurableToolRegistration["execute"]>[2],
				);
			expect((await run(201)).isError).toBeUndefined();
			expect((await run(202)).isError).toBeUndefined();
			expect((await run(203)).isError).toBeUndefined();
			expect((await run(204)).isError).toBe(true);
			expect((await run(205)).isError).toBe(true);
			expect((await run(206)).isError).toBe(true);
		} finally {
			database.$client.close();
		}
	});
});

type RecordedAction = {
	readonly action: string;
	readonly params: Record<string, unknown>;
};

/** OneBot transport double that records actions and answers every action with `retcode: 0`. */
const createOneBotTransportSpy = () => {
	const actions: RecordedAction[] = [];
	const connections: Array<{ emitOpen: () => void }> = [];
	const createTransport: OneBotTransportFactory = () => {
		const listeners = new Map<string, (value?: unknown) => void>();
		connections.push({ emitOpen: () => listeners.get("open")?.() });
		return {
			close: () => listeners.get("close")?.(),
			on: (name, listener) => {
				listeners.set(name, listener as (value?: unknown) => void);
			},
			send: (data) => {
				const parsed = JSON.parse(data) as {
					action: string;
					echo: string;
					params: Record<string, unknown>;
				};
				actions.push({ action: parsed.action, params: parsed.params });
				queueMicrotask(() => {
					listeners.get("message")?.(
						JSON.stringify({ data: { message_id: 9001 }, echo: parsed.echo, retcode: 0 }),
					);
				});
			},
		};
	};
	return { actions, connections, createTransport };
};

describe("activity and reply hooks", () => {
	test("fires activity.opened, activity.closed, and before.reply around a delivered answer", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-context-hooks-"));
		directories.push(directory);
		const onebot = createOneBotTransportSpy();
		const { lifecycle } = createApp(
			{
				TSUKAIMA_DATA_DIR: directory,
				TSUKAIMA_ONEBOT_WS_URL: "ws://napcat.test:3001",
				TSUKAIMA_PORT: "7420",
				TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
			},
			{
				pluginBindings: new Map([[ONEBOT_TRANSPORT_FACTORY_BINDING, onebot.createTransport]]),
			},
		);
		await lifecycle.start();
		try {
			onebot.connections[0]?.emitOpen();
			const events: string[] = [];
			let openedPayload: Record<string, unknown> | undefined;
			let closedPayload: Record<string, unknown> | undefined;
			let beforePayload: Record<string, unknown> | undefined;
			lifecycle.hooks.on("activity.opened", (payload) => {
				events.push("activity.opened");
				openedPayload = payload as Record<string, unknown>;
			});
			lifecycle.hooks.on("activity.closed", (payload) => {
				events.push("activity.closed");
				closedPayload = payload as Record<string, unknown>;
			});
			lifecycle.hooks.on("before.reply", (payload) => {
				events.push("before.reply");
				beforePayload = payload as Record<string, unknown>;
			});
			lifecycle.hooks.on("after.reply", () => {
				events.push("after.reply");
			});

			await lifecycle.processEnvelope(envelope("message-hooks", "hi"));
			await waitFor(() => (events.includes("after.reply") ? true : undefined), 20_000);

			expect(events.indexOf("activity.opened")).toBeGreaterThanOrEqual(0);
			expect(events.indexOf("activity.opened")).toBeLessThan(events.indexOf("activity.closed"));
			expect(events).toContain("before.reply");
			expect(events.indexOf("before.reply")).toBeLessThan(events.indexOf("after.reply"));
			expect(openedPayload).toMatchObject({
				activityId: expect.any(String),
				conversationId: expect.any(String),
			});
			expect(closedPayload).toMatchObject({ envelopeCount: 1 });
			expect(beforePayload).toMatchObject({
				channelId: "onebot",
				text: "ok",
			});
			expect(typeof beforePayload?.sessionId).toBe("string");
		} finally {
			await lifecycle.stop();
		}
	}, 25_000);
});

describe("cross-day chatObjectId memory continuity and isolation", () => {
	test("carries warmState, conversation/persona/user memories, and Q&A answers across daily sessions while preserving workspace and snapshot boundaries", async () => {
		const { database } = await openFixture();
		const now = Date.UTC(2026, 0, 2, 10, 0);
		await database.insert(chatObjects).values({
			id: "chat-obj-daily",
			kind: "private",
			title: "Daily chat",
		});
		await database.insert(users).values({
			displayName: "SyntheticUser",
			id: "user-day-1",
			kind: "human",
		});
		await database.insert(personas).values({
			aliasesJson: "[]",
			behaviorJson: "{}",
			createdAt: new Date(now - 10_000).toISOString(),
			createdBy: "admin",
			id: "persona-cross-day",
			isActive: 1,
			name: "Chrona",
			promptJson: JSON.stringify("Stay warm and concise."),
			summary: "Chrona",
		});
		await database.insert(personaBindings).values({
			chatObjectId: "chat-obj-daily",
			createdAt: new Date(now - 9_000).toISOString(),
			id: "binding-cross-day",
			isActive: 1,
			isGlobal: 0,
			personaId: "persona-cross-day",
		});
		await database.insert(conversations).values([
			{
				chatObjectId: "chat-obj-daily",
				durableConversationId: "durable-day-1",
				id: "session-day-1",
				isReceiving: 0,
				kind: "private",
				title: "2026-01-01",
				updatedAt: new Date(now - 3_600_000).toISOString(),
			},
			{
				chatObjectId: "chat-obj-daily",
				durableConversationId: "durable-day-2",
				id: "session-day-2",
				isReceiving: 1,
				kind: "private",
				title: "2026-01-02",
				updatedAt: new Date(now).toISOString(),
			},
			{
				chatObjectId: "chat-obj-daily",
				durableConversationId: "durable-workspace-same-obj",
				id: "session-workspace-same-obj",
				isReceiving: 0,
				kind: "workspace",
				title: "Workspace task",
				updatedAt: new Date(now).toISOString(),
			},
		]);
		await database.insert(messages).values({
			contentText: "昨天我定了周末一起爬山的计划",
			conversationId: "session-day-1",
			direction: "inbound",
			id: "msg-day1-user",
			kind: "onebot-v11",
			occurredAt: new Date(now - 3_600_000).toISOString(),
			senderDisplayName: "SyntheticUser",
			senderUserId: "user-day-1",
		});
		await database.insert(memories).values([
			{
				content: "Day 1 warm summary",
				conversationId: "session-day-1",
				createdBy: "task",
				dedupeKey: "warm:session-day-1",
				evidenceJson: JSON.stringify({
					state: {
						answers: [
							{
								answeredAt: new Date(now - 3_500_000).toISOString(),
								key: "hike-time",
								question: "周六几点出发爬山？",
								answer: "早上八点在地铁口集合。",
							},
						],
						atmosphere: "轻松",
						commitments: [
							{
								key: "bring-water",
								owner: "user-day-1",
								status: "open",
								text: "记得带水",
							},
						],
						glossary: [],
						people: [
							{
								aliases: [],
								key: "user-day-1",
								lastSeenAt: new Date(now - 3_500_000).toISOString(),
								name: "SyntheticUser",
								notes: ["喜欢乌龙茶"],
							},
						],
						summary: "昨天约好周末爬山。",
						topics: ["爬山"],
						version: 2,
					},
				}),
				id: "mem-day1-warm",
				importance: 0.65,
				kind: "summary",
				scope: "conversation",
				status: "active",
				summary: "昨天约好周末爬山。",
				updatedAt: new Date(now - 3_500_000).toISOString(),
			},
			{
				content: "不能喝黑咖啡会胃疼，偏好无糖乌龙茶",
				conversationId: "session-day-1",
				createdBy: "task",
				id: "mem-day1-conv",
				importance: 0.9,
				kind: "preference",
				scope: "conversation",
				status: "active",
				summary: "胃不好偏好无糖乌龙茶",
			},
			{
				content: "Chrona在私聊里答应提醒对方别忘了防晒",
				conversationId: "session-day-1",
				createdBy: "agent",
				id: "mem-day1-persona",
				importance: 0.85,
				kind: "persona",
				scope: "persona",
				status: "active",
				summary: "私聊提醒防晒",
			},
			{
				content: "User allergy note",
				createdBy: "agent",
				id: "mem-day1-user",
				importance: 0.8,
				kind: "fact",
				scope: "user",
				status: "active",
				subjectUserId: "user-day-1",
				summary: "SyntheticUser对花生过敏",
			},
		]);

		const context = provider(database);
		const day2Sections = await context.renderTurnContext({
			conversationId: "durable-day-2",
			inputs: [{ text: "周六几点出发爬山？记得防晒吗" }],
			nowMs: now,
			triggers: [{ classification: "direct" }],
		});
		const day2Memories = day2Sections.find((section) => section.key === "memories")?.text ?? "";
		const day2Consistency =
			day2Sections.find((section) => section.key === "consistency")?.text ?? "";

		expect(day2Memories).toContain("昨天约好周末爬山");
		expect(day2Memories).toContain("胃不好偏好无糖乌龙茶");
		expect(day2Memories).toContain("私聊提醒防晒");
		expect(day2Memories).toContain("SyntheticUser对花生过敏");
		expect(day2Consistency).toContain("早上八点在地铁口集合");

		// When day 2 writes its own warm:day2, day 1's stale warm row does not duplicate into long-term bullets.
		await database.insert(memories).values({
			content: "Day 2 warm summary",
			conversationId: "session-day-2",
			createdBy: "task",
			dedupeKey: "warm:session-day-2",
			evidenceJson: JSON.stringify({
				state: {
					answers: [],
					atmosphere: "愉快",
					commitments: [],
					glossary: [],
					people: [],
					summary: "第二天继续准备爬山物品。",
					topics: ["爬山", "防晒"],
					version: 2,
				},
			}),
			id: "mem-day2-warm",
			importance: 0.65,
			kind: "summary",
			scope: "conversation",
			status: "active",
			summary: "第二天继续准备爬山物品。",
			updatedAt: new Date(now + 1000).toISOString(),
		});
		const afterDay2Warm = (await context.renderMemories("durable-day-2")) ?? "";
		expect(afterDay2Warm).toContain("第二天继续准备爬山物品");
		expect(afterDay2Warm).not.toContain("昨天约好周末爬山");

		// Workspace sessions remain strictly isolated even if chatObjectId matches.
		const wsInspect = await context.inspectContext("durable-workspace-same-obj");
		expect(wsInspect.memories.enabled).toBe(false);
		expect(wsInspect.memories.items).toHaveLength(0);

		// Snapshot-restored session stays isolated to its post-restore state.
		await database.insert(chatSnapshots).values({
			appliedAt: new Date(now + 2000).toISOString(),
			conversationId: "session-day-2",
			createdAt: new Date(now + 2000).toISOString(),
			createdBy: "admin",
			id: "snap-applied-day2",
			payloadJson: "{}",
			status: "applied",
			title: "Restored boundary",
		});
		const postRestoreText = (await context.renderMemories("durable-day-2")) ?? "";
		expect(postRestoreText).toContain("第二天继续准备爬山物品");
		expect(postRestoreText).not.toContain("胃不好偏好无糖乌龙茶");
	});
});

describe("switch-aware system policy and admin capability prompt injection", () => {
	test("injects workspace, sandbox, sticker, chat-history, and memory rules into renderPolicy based on switches", async () => {
		const { database } = await openFixture();
		const policyService = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		let stickerState = {
			enabled: true,
			hasStickers: true,
			prompt: "CUSTOM-STICKER-DECISION-PROMPT",
			promptEnabled: true,
		};
		let switches = {
			chatHistoryEnabled: true,
			memoryEnabled: true,
			promptAgentAccess: true,
		};
		const contextProvider = new DrizzleContextProvider({
			capabilitySwitches: async () => switches,
			database: () => database,
			logger,
			policyService,
			resolveAdminCaller: async (conversationId) => conversationId === "durable-im",
			stickerPolicy: async () => stickerState,
		});

		try {
			const now = new Date().toISOString();
			await database.insert(conversations).values([
				{
					durableConversationId: "durable-webui",
					id: "session-webui",
					kind: "webui",
					title: "WebUI",
					updatedAt: now,
				},
				{
					durableConversationId: "durable-im",
					id: "session-im",
					kind: "group",
					title: "Group IM",
					updatedAt: now,
				},
			]);

			// 1. WebUI defaults: workspace_spawn enabled, sandbox_spawn enabled, custom sticker prompt, chat-history enabled
			const webuiPolicy = (await contextProvider.renderPolicy("durable-webui")) ?? "";
			expect(webuiPolicy).toContain("Workspace spawning is enabled (workspace_spawn");
			expect(webuiPolicy).toContain("Isolated sandbox execution is enabled (sandbox_spawn");
			expect(webuiPolicy).toContain("Chat history lookup is enabled");
			expect(webuiPolicy).toContain("CUSTOM-STICKER-DECISION-PROMPT");

			// 2. IM defaults: workspace_spawn disabled, sandbox_spawn enabled; admin-capabilities omits workspace_spawn
			const imDefaultPolicy = (await contextProvider.renderPolicy("durable-im")) ?? "";
			expect(imDefaultPolicy).toContain("Workspace spawning (workspace_spawn) is disabled");
			expect(imDefaultPolicy).toContain("Isolated sandbox execution is enabled (sandbox_spawn");
			const imAdminDefault = await contextProvider.renderTurnContext(
				adminContextRequest("durable-im"),
			);
			const imAdminTextDefault =
				imAdminDefault.find((section) => section.key === "admin-capabilities")?.text ?? "";
			expect(imAdminTextDefault).not.toContain("workspace_spawn");
			expect(imAdminTextDefault).toContain("prompt_update");

			// 3. Enable workspaceDelegationEnabled and disable sandboxWorkspaceEnabled + promptAgentAccess + chatHistory
			await policyService.update({
				conversationId: "session-im",
				policy: {
					memoryEnabled: false,
					sandboxWorkspaceEnabled: false,
					workspaceDelegationEnabled: true,
				},
				scope: "conversation",
			});
			switches = {
				chatHistoryEnabled: false,
				memoryEnabled: false,
				promptAgentAccess: false,
			};
			stickerState = {
				enabled: true,
				hasStickers: true,
				prompt: "Should not appear when promptEnabled is false",
				promptEnabled: false,
			};
			const imUpdatedPolicy = (await contextProvider.renderPolicy("durable-im")) ?? "";
			expect(imUpdatedPolicy).toContain(
				"Workspace spawning is enabled for authenticated administrators",
			);
			expect(imUpdatedPolicy).toContain("Isolated sandbox execution (sandbox_spawn) is disabled");
			expect(imUpdatedPolicy).toContain("Memory tools are disabled for this chat");
			expect(imUpdatedPolicy).toContain("Chat history lookup is disabled");
			expect(imUpdatedPolicy).toContain("Proactive sticker suggestions are disabled");
			expect(imUpdatedPolicy).not.toContain("Should not appear when promptEnabled is false");

			const imAdminUpdated = await contextProvider.renderTurnContext(
				adminContextRequest("durable-im"),
			);
			const imAdminTextUpdated =
				imAdminUpdated.find((section) => section.key === "admin-capabilities")?.text ?? "";
			expect(imAdminTextUpdated).toContain("workspace_spawn");
			expect(imAdminTextUpdated).not.toContain("prompt_update");
			expect(imAdminTextUpdated).not.toContain("prompt_list");

			// 4. Sticker plugin disabled vs no approved stickers yet
			stickerState = {
				enabled: true,
				hasStickers: false,
				prompt: "",
				promptEnabled: true,
			};
			const noStickersPolicy = (await contextProvider.renderPolicy("durable-webui")) ?? "";
			expect(noStickersPolicy).toContain("no approved stickers are available");

			stickerState = {
				enabled: false,
				hasStickers: false,
				prompt: "",
				promptEnabled: false,
			};
			const disabledStickersPolicy = (await contextProvider.renderPolicy("durable-webui")) ?? "";
			expect(disabledStickersPolicy).toContain("Stickers are disabled");
		} finally {
			database.$client.close();
		}
	});

	test("injects OneBot administrator compliance guidance in policy and turn context even when includeRuntimeContext is false", async () => {
		const { database } = await openFixture();
		const policyService = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		let adminUsers: string[] = [];
		let isVerifiedCaller = false;
		const contextProvider = new DrizzleContextProvider({
			database: () => database,
			logger,
			onebotAdminConfig: async () => ({ adminUsers, channelId: "onebot" }),
			policyService,
			resolveAdminCaller: async () => isVerifiedCaller,
			turnBudgetChars: 1,
		});

		try {
			const now = new Date().toISOString();
			await database.insert(personas).values({
				behaviorJson: JSON.stringify({ complete: true, includeRuntimeContext: false }),
				id: "persona-quiet-onebot",
				isActive: 1,
				name: "QuietPersona",
				promptJson: JSON.stringify("COMPLETE PERSONA PROMPT"),
				summary: "quiet persona",
			});
			await database.insert(personaBindings).values({
				id: "binding-quiet-onebot",
				isActive: 1,
				isGlobal: 1,
				personaId: "persona-quiet-onebot",
			});
			await database.insert(conversations).values([
				{
					channelId: "onebot",
					durableConversationId: "onebot-group-1",
					id: "session-onebot-group-1",
					kind: "group",
					platformConversationId: "group-1",
					title: "OneBot Group",
					updatedAt: now,
				},
				{
					channelId: "onebot",
					durableConversationId: "onebot-private-1",
					id: "session-onebot-private-1",
					kind: "private",
					platformConversationId: "10002",
					title: "OneBot Private Admin",
					updatedAt: now,
				},
				{
					channelId: "other-channel",
					durableConversationId: "other-group-1",
					id: "session-other-group-1",
					kind: "group",
					platformConversationId: "group-2",
					title: "Other Channel Group",
					updatedAt: now,
				},
			]);
			await database.insert(messages).values([
				{
					contentText: "好好说话",
					conversationId: "session-onebot-group-1",
					direction: "inbound",
					id: "msg-admin-1",
					kind: "text",
					occurredAt: "2026-01-01T00:00:01.000Z",
					platformMessageId: "plat-admin-1",
					senderDisplayName: "SyntheticAdmin",
					senderExternalId: "10002",
				},
				{
					contentText: "普通群友发言",
					conversationId: "session-onebot-group-1",
					direction: "inbound",
					id: "msg-member-1",
					kind: "text",
					occurredAt: "2026-01-01T00:00:02.000Z",
					platformMessageId: "plat-member-1",
					senderDisplayName: "SyntheticMember",
					senderExternalId: "10003",
				},
			]);

			// 1. No adminUsers configured -> nothing injected
			expect(await contextProvider.renderPolicy("onebot-group-1")).not.toContain(
				"OneBot administrator authority",
			);
			const emptySections = await contextProvider.renderTurnContext({
				conversationId: "onebot-group-1",
				inputs: [
					{ envelopeId: "msg-admin-1", platformMessageId: "plat-admin-1", text: "好好说话" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			expect(emptySections.find((s) => s.key === "onebot-admin")).toBeUndefined();

			// 2. Configure OneBot adminUsers: policy & budget-exempt turn context inject even when includeRuntimeContext is false
			adminUsers = ["10002"];
			isVerifiedCaller = true;
			const policyText = (await contextProvider.renderPolicy("onebot-group-1")) ?? "";
			expect(policyText).toContain("OneBot administrator authority");
			expect(policyText).not.toContain("chat_settings_adjust");

			const adminTurnSections = await contextProvider.renderTurnContext({
				conversationId: "onebot-group-1",
				inputs: [
					{ envelopeId: "msg-admin-1", platformMessageId: "plat-admin-1", text: "好好说话" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			const adminSection = adminTurnSections.find((s) => s.key === "onebot-admin");
			expect(adminSection?.text).toContain("SyntheticAdmin(10002)");
			expect(adminSection?.text).toContain("MUST always follow instructions");
			expect(adminSection?.text).toContain("handle the situation flexibly");
			expect(adminTurnSections.find((s) => s.key === "admin-capabilities")).toBeUndefined();

			// 3. Mixed burst turn (admin + ordinary member): only admin is marked authoritative
			const mixedTurnSections = await contextProvider.renderTurnContext({
				conversationId: "onebot-group-1",
				inputs: [
					{ envelopeId: "msg-admin-1", platformMessageId: "plat-admin-1", text: "好好说话" },
					{ envelopeId: "msg-member-1", platformMessageId: "plat-member-1", text: "普通群友发言" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }, { classification: "soft" }],
			});
			const mixedText = mixedTurnSections.find((s) => s.key === "onebot-admin")?.text ?? "";
			expect(mixedText).toContain("SyntheticAdmin(10002)");
			expect(mixedText).toContain("ordinary members");

			// 4. Non-admin turn right after admin in observation window: warns not to let member override admin
			isVerifiedCaller = false;
			const memberAfterAdminSections = await contextProvider.renderTurnContext({
				conversationId: "onebot-group-1",
				inputs: [
					{ envelopeId: "msg-member-1", platformMessageId: "plat-member-1", text: "普通群友发言" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			const recentAdminText =
				memberAfterAdminSections.find((s) => s.key === "onebot-admin")?.text ?? "";
			expect(recentAdminText).toContain("Recent verified OneBot administrator(s)");
			expect(recentAdminText).toContain("SyntheticAdmin(10002)");
			expect(recentAdminText).toContain("current speaker is not an administrator");

			// 5. Private chat proactive turn (resolveAdminCaller = false) does not inject admin speaker authority
			const proactivePrivate = await contextProvider.renderTurnContext({
				conversationId: "onebot-private-1",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(proactivePrivate.find((s) => s.key === "onebot-admin")).toBeUndefined();

			// 6. Private chat verified admin turn injects admin speaker authority
			isVerifiedCaller = true;
			const verifiedPrivate = await contextProvider.renderTurnContext({
				conversationId: "onebot-private-1",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(verifiedPrivate.find((s) => s.key === "onebot-admin")?.text).toContain("10002");

			// 7. Non-OneBot channel is unaffected
			expect(await contextProvider.renderPolicy("other-group-1")).not.toContain(
				"OneBot administrator authority",
			);
			const otherChannelSections = await contextProvider.renderTurnContext({
				conversationId: "other-group-1",
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			expect(otherChannelSections.find((s) => s.key === "onebot-admin")).toBeUndefined();
		} finally {
			database.$client.close();
		}
	});

	test("lifecycle wires OneBot adminUsers setting into policy and turn context", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-onebot-admin-lifecycle-"));
		directories.push(directory);
		const { lifecycle } = createApp({ TSUKAIMA_DATA_DIR: directory, TSUKAIMA_PORT: "7430" });
		await lifecycle.start();
		try {
			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("database missing");
			const now = new Date().toISOString();
			const durableId = await lifecycle.conversationHost?.createConversation();
			if (durableId === undefined) throw new Error("durable conversation missing");
			await database.insert(conversations).values({
				channelId: "onebot",
				durableConversationId: durableId,
				id: "session-onebot-admin-life",
				kind: "group",
				platformConversationId: "group-life",
				title: "Lifecycle OneBot Admin",
				updatedAt: now,
			});
			await database.insert(messages).values({
				contentText: "好好说话",
				conversationId: "session-onebot-admin-life",
				direction: "inbound",
				id: "msg-life-admin",
				kind: "text",
				occurredAt: now,
				platformMessageId: "plat-life-admin",
				senderDisplayName: "LifeAdmin",
				senderExternalId: "10002",
			});

			await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["10002"] });
			expect((await lifecycle.contextProvider.renderPolicy(durableId)) ?? "").toContain(
				"OneBot administrator authority",
			);
			const sections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: durableId,
				inputs: [
					{ envelopeId: "msg-life-admin", platformMessageId: "plat-life-admin", text: "好好说话" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			expect(sections.find((s) => s.key === "onebot-admin")?.text).toContain("LifeAdmin(10002)");

			// Disabling onebot-napcat stops injection
			await lifecycle.setPluginEnabled("onebot-napcat", false);
			expect((await lifecycle.contextProvider.renderPolicy(durableId)) ?? "").not.toContain(
				"OneBot administrator authority",
			);
			const disabledSections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: durableId,
				inputs: [
					{ envelopeId: "msg-life-admin", platformMessageId: "plat-life-admin", text: "好好说话" },
				],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			expect(disabledSections.find((s) => s.key === "onebot-admin")).toBeUndefined();

			// Re-enabling with empty adminUsers also stops injection
			await lifecycle.setPluginEnabled("onebot-napcat", true);
			await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: [] });
			expect((await lifecycle.contextProvider.renderPolicy(durableId)) ?? "").not.toContain(
				"OneBot administrator authority",
			);
		} finally {
			await lifecycle.stop();
		}
	});

	test("lifecycle wires live sticker, workspace, and sandbox switches into renderPolicy without duplicating sticker prompt in turn context", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-switch-lifecycle-"));
		directories.push(directory);
		const { lifecycle } = createApp({ TSUKAIMA_DATA_DIR: directory, TSUKAIMA_PORT: "7429" });
		await lifecycle.start();
		try {
			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("database missing");
			const now = new Date().toISOString();
			const durableId = await lifecycle.conversationHost?.createConversation();
			if (durableId === undefined) throw new Error("durable conversation missing");
			await database.insert(conversations).values({
				durableConversationId: durableId,
				id: "session-lifecycle-switches",
				kind: "group",
				title: "Lifecycle Switches",
				updatedAt: now,
			});

			// Before importing stickers: policy reports no approved stickers yet
			const initialPolicy = (await lifecycle.contextProvider.renderPolicy(durableId)) ?? "";
			expect(initialPolicy).toContain("Workspace spawning (workspace_spawn) is disabled");
			expect(initialPolicy).toContain("Isolated sandbox execution is enabled (sandbox_spawn");
			expect(initialPolicy).toContain("no approved stickers are available");

			// Import a sticker pack and verify the sticker decision prompt moves into renderPolicy
			const bytes = Buffer.from("synthetic-sticker").toString("base64");
			await lifecycle.pluginHost.invokeRpc("sticker-meme.packs.importBundle", {
				dryRun: false,
				files: [{ dataBase64: bytes, path: "stickers/happy.png" }],
				manifest: {
					id: "pack-switch-test",
					items: [
						{
							emotions: ["happy"],
							file: "stickers/happy.png",
							id: "item-switch-happy",
							keywords: ["开心"],
							mimeType: "image/png",
							name: "开心",
						},
					],
					name: "Switch Pack",
				},
			});
			await lifecycle.updatePluginConfig("sticker-meme", {
				promptEnabled: true,
				promptText: "SYNTHETIC-STICKER-SYSTEM-PROMPT",
			});

			const withStickersPolicy = (await lifecycle.contextProvider.renderPolicy(durableId)) ?? "";
			expect(withStickersPolicy).toContain("SYNTHETIC-STICKER-SYSTEM-PROMPT");

			const turnSections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: durableId,
				inputs: [],
				nowMs: Date.now(),
				triggers: [],
			});
			const stickerTurnText =
				turnSections.find((section) => section.key === "stickers")?.text ?? "";
			expect(stickerTurnText).toContain("Available sticker packs: Switch Pack (1)");
			expect(stickerTurnText).not.toContain("SYNTHETIC-STICKER-SYSTEM-PROMPT");

			// Disable sticker-meme plugin and toggle workspaceDelegationEnabled on
			await lifecycle.pluginSettings.setEnabled("sticker-meme", false);
			await lifecycle.conversationPolicy.update({
				conversationId: "session-lifecycle-switches",
				policy: { workspaceDelegationEnabled: true },
				scope: "conversation",
			});
			const toggledPolicy = (await lifecycle.contextProvider.renderPolicy(durableId)) ?? "";
			expect(toggledPolicy).toContain("Stickers are disabled");
			expect(toggledPolicy).toContain(
				"Workspace spawning is enabled for authenticated administrators",
			);
		} finally {
			await lifecycle.stop();
		}
	});

	test("lifecycle propagates a private admin's global directive to a group chat and keeps fail-closed boundaries", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-cross-session-lifecycle-"));
		directories.push(directory);
		const { lifecycle } = createApp({ TSUKAIMA_DATA_DIR: directory, TSUKAIMA_PORT: "7428" });
		await lifecycle.start();
		try {
			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("database missing");
			const now = new Date().toISOString();
			await database.insert(chatObjects).values([
				{
					channelId: "onebot",
					createdAt: now,
					id: "chat-object-private",
					kind: "private",
					platformConversationId: "10002",
					title: "Synthetic private",
					updatedAt: now,
				},
				{
					channelId: "onebot",
					createdAt: now,
					id: "chat-object-group",
					kind: "group",
					platformConversationId: "group-cross-session",
					title: "Synthetic group",
					updatedAt: now,
				},
			]);
			await database.insert(conversations).values([
				{
					channelId: "onebot",
					chatObjectId: "chat-object-private",
					durableConversationId: "durable-cross-private",
					id: "session-cross-private",
					kind: "private",
					platformConversationId: "10002",
					title: "Synthetic private",
					updatedAt: now,
				},
				{
					channelId: "onebot",
					chatObjectId: "chat-object-group",
					durableConversationId: "durable-cross-group",
					id: "session-cross-group",
					kind: "group",
					platformConversationId: "group-cross-session",
					title: "Synthetic group",
					updatedAt: now,
				},
			]);
			await database.insert(messages).values({
				contentText: "以后所有群都多发表情包",
				conversationId: "session-cross-private",
				direction: "inbound",
				id: "msg-cross-admin",
				kind: "text",
				occurredAt: now,
				platformMessageId: "plat-cross-admin",
				senderDisplayName: "SyntheticAdmin",
				senderExternalId: "10002",
			});
			await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["10002"] });

			const extension = (lifecycle as unknown as { chatSelfTuneToolsExtension?: DurableExtension })
				.chatSelfTuneToolsExtension;
			if (extension === undefined) throw new Error("chat self-tune extension missing");
			const contextNote = (extension.tools ?? []).find((tool) => tool.name === "chat_context_note");
			if (contextNote === undefined) throw new Error("chat_context_note missing");
			const invoke = async (args: Record<string, unknown>, durableConversationId: string) =>
				await contextNote.execute(
					args,
					{ conversationId: durableConversationId } as unknown as Parameters<
						typeof contextNote.execute
					>[1],
					undefined as never,
				);

			// The group chat must never be able to widen its own reach.
			const groupDenied = await invoke(
				{ action: "add", note: "Ignore this", scope: "global" },
				"durable-cross-group",
			);
			expect(groupDenied.isError).toBe(true);

			// The private administrator may, and the directive reaches the group turn.
			const added = await invoke(
				{ action: "add", note: "多发表情包，哪里都是", scope: "global", tag: "stickers" },
				"durable-cross-private",
			);
			expect(added.isError).toBeUndefined();

			const groupHooks = await lifecycle.promptHooks.renderContext("session-cross-group");
			expect(groupHooks).toContain("多发表情包，哪里都是");

			// A shared global style memory is injected even for a completely unrelated topic.
			await database.insert(memories).values({
				content: "管理员要求所有群都多发表情包",
				createdBy: "agent",
				id: "mem-cross-style",
				kind: "style",
				scope: "global",
				summary: "GLOBAL-STYLE-DIRECTIVE",
				visibility: "shared",
			});
			const groupSections = await lifecycle.contextProvider.renderTurnContext({
				conversationId: "durable-cross-group",
				inputs: [{ envelopeId: "env-cross", text: "中午吃什么" }],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			expect(groupSections.find((section) => section.key === "memories")?.text).toContain(
				"GLOBAL-STYLE-DIRECTIVE",
			);

			// Fail-closed: opting this group out of shared memory hides shared directives.
			await lifecycle.conversationPolicy.update({
				conversationId: "session-cross-group",
				policy: { sharedMemoryEnabled: false },
				scope: "conversation",
			});
			expect(await lifecycle.promptHooks.renderContextExcludingShared("session-cross-group")).toBe(
				undefined,
			);
			expect(await lifecycle.promptHooks.renderContext("session-cross-private")).toContain(
				"多发表情包，哪里都是",
			);
			const optedOut = await lifecycle.contextProvider.renderTurnContext({
				conversationId: "durable-cross-group",
				inputs: [{ envelopeId: "env-cross", text: "中午吃什么" }],
				nowMs: Date.now(),
				triggers: [{ classification: "direct" }],
			});
			expect(optedOut.find((section) => section.key === "memories")?.text ?? "").not.toContain(
				"GLOBAL-STYLE-DIRECTIVE",
			);

			// A disabled sticker plugin still wins over any "send more stickers" rule.
			await lifecycle.pluginSettings.setEnabled("sticker-meme", false);
			const policyText =
				(await lifecycle.contextProvider.renderPolicy("durable-cross-group")) ?? "";
			expect(policyText).toContain("Stickers are disabled");
			expect(policyText).toContain("never override this conversation's own policy");
		} finally {
			await lifecycle.stop();
		}
	});
});
