import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { createLogger } from "../src/logging.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

describe("TurnAuthTracker WebUI & mixed-steer tainting", () => {
	test("does not falsely taint single-sender WebUI admin turns when senderExternalId is undefined", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-turn-auth-webui-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		try {
			migrateDomainDatabase(db);
			const nowIso = new Date().toISOString();
			await db.insert(chatObjects).values({
				id: "chat_webui_1",
				kind: "webui",
				title: "WebUI Admin",
				status: "active",
				createdAt: nowIso,
				updatedAt: nowIso,
			});
			await db.insert(conversations).values({
				id: "sess_webui_1",
				chatObjectId: "chat_webui_1",
				durableConversationId: "durable_webui_1",
				kind: "webui",
				title: "WebUI Admin",
				status: "active",
				createdAt: nowIso,
				updatedAt: nowIso,
			});

			const tracker = new TurnAuthTracker({
				conversationHost: () => undefined,
				conversationPolicy: () =>
					({
						effectivePolicy: async () => ({
							sandboxWorkspaceEnabled: true,
							workspaceDelegationEnabled: true,
						}),
					}) as never,
				domainDatabase: () => db,
				pluginHost: () => ({}) as never,
				pluginSettings: () => ({ read: async () => ({}) }) as never,
				promptHooks: () => ({}) as never,
				prompts: () => ({}) as never,
				replyDispatcher: () => ({}) as never,
				runtimeLog: createLogger({ level: "error" }),
				schedules: () => ({}) as never,
				sessionIdForDurableConversation: () => "sess_webui_1",
			});

			tracker.noteTurnSender({
				conversationId: "durable_webui_1",
				submissionRequestId: "req_webui_1",
				whenBusy: "follow-up",
			});

			const chain = await tracker.buildAuthChain("durable_webui_1", "chat");
			expect(chain.tainted).toBe(false);
			expect(chain.principal.chatKind).toBe("webui");
			expect(chain.principal.isAdmin).toBe(true);

			// Now simulate a mixed-steer into the active run -> MUST taint fail-closed
			tracker.noteTurnSender({
				conversationId: "durable_webui_1",
				senderExternalId: "external-user-2",
				submissionRequestId: "req_webui_steer_2",
				whenBusy: "steer",
			});

			const taintedChain = await tracker.buildAuthChain("durable_webui_1", "chat");
			expect(taintedChain.tainted).toBe(true);
			expect(taintedChain.taintReason).toBe("mixed_steer");
			expect(taintedChain.principal.isAdmin).toBe(false);
		} finally {
			db.$client.close();
		}
	});
});
