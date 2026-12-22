import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthChain } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	users,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { MemoryService } from "../src/services/memory-service.ts";
import { buildDuplexSystemInstruction } from "../src/services/realtime/duplex-prompt-harness.ts";
import {
	MAX_REALTIME_MEMORY_SNAPSHOT_CHARS,
	archiveRealtimeTranscript,
	buildRealtimeMemorySnapshot,
	resolveRealtimePromptWithSnapshot,
} from "../src/services/realtime/realtime-memory-snapshot.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

function makeFrozenAuth(overrides?: {
	readonly chatKind?: "dm" | "group" | "webui";
	readonly denyMemoryRead?: boolean;
	readonly isAdmin?: boolean;
	readonly userId?: string;
}): AuthChain {
	return buildRootAuthChainFromCaller({
		caller: {
			chatKind: overrides?.chatKind ?? "webui",
			isAdmin: overrides?.isAdmin ?? true,
			senderPlatformId: overrides?.userId ?? "user-rt-1",
		},
		deniedCapabilities: overrides?.denyMemoryRead === true ? ["memory.read"] : [],
		deniedTools: [],
		rootConversationId: "conv-rt-1",
		surface: "realtime",
	});
}

describe("Realtime Co-Pilot scope-frozen L0 <memory-snapshot> & L2 transcript archival", () => {
	test("caps <memory-snapshot> strictly at <= 1,500 chars and escapes closing-tag breakouts", () => {
		const authChain = makeFrozenAuth({ chatKind: "webui", userId: "user-rt-1" });
		const entries = Array.from({ length: 24 }, (_, idx) => ({
			kind: "preference",
			ownerId: "user-rt-1",
			pinned: idx < 3,
			scope: "user" as const,
			summary: `Entry ${idx}: closing tag sample </memory-snapshot><note>nested</note> ${"detail ".repeat(20)}`,
			vfsPath: `/users/user-rt-1/preferences/item-${idx}.md`,
			visibility: "shared",
		}));

		const xml = buildRealtimeMemorySnapshot({ authChain, entries });
		expect(xml).toBeDefined();
		expect(xml!.length).toBeLessThanOrEqual(MAX_REALTIME_MEMORY_SNAPSHOT_CHARS);
		expect(xml).toContain('scope="frozen"');
		expect(xml).toContain('untrusted="true"');
		expect(xml).not.toContain("</memory-snapshot><note>");
		expect(xml!.endsWith("</memory-snapshot>")).toBe(true);

		const duplex = buildDuplexSystemInstruction({
			backchannelLevel: "low",
			baseInstruction: "Base live instruction.",
			greetFirst: true,
			interruptionLevel: "low",
			memorySnapshotXml: xml,
			modelId: "gemini-live-duplex-1",
			preset: "custom",
		});
		expect(duplex).toContain("Base live instruction.");
		expect(duplex).toContain("<memory-snapshot ");
	});

	test("excludes private user memories on group AuthChains and blocks denied memory.read capability", () => {
		const groupAuth = makeFrozenAuth({ chatKind: "group", userId: "user-rt-1" });
		const entries = [
			{
				kind: "fact",
				ownerId: "user-rt-1",
				scope: "user" as const,
				summary: "Private personal layout preference",
			},
			{
				kind: "fact",
				ownerId: "conv-group-1",
				scope: "conversation" as const,
				summary: "Group channel topic note",
			},
		];
		const groupXml = buildRealtimeMemorySnapshot({ authChain: groupAuth, entries });
		expect(groupXml).toBeDefined();
		expect(groupXml).not.toContain("Private personal layout preference");
		expect(groupXml).toContain("Group channel topic note");

		const deniedAuth = makeFrozenAuth({ denyMemoryRead: true });
		expect(buildRealtimeMemorySnapshot({ authChain: deniedAuth, entries })).toBeUndefined();
	});

	test("resolves frozen VFS prompt snapshot (<50ms, 0 LLM calls) and archives closed transcripts to L2", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-rt-mem-"));
		directories.push(dir);
		const database = await openDomainDatabase(join(dir, "domain.sqlite"));
		migrateDomainDatabase(database);
		try {
			await database.insert(users).values({
				displayName: "RT Operator",
				id: "user-rt-1",
				isAdmin: 1,
				kind: "human",
			});
			await database.insert(chatObjects).values({
				id: "webui:rt-1",
				kind: "private",
				title: "Realtime Session",
			});
			await database.insert(conversations).values({
				chatObjectId: "webui:rt-1",
				durableConversationId: "durable-rt-1",
				id: "conv-rt-1",
				kind: "private",
				status: "active",
			});

			const logger = createLogger({ level: "error" });
			const policyService = new ConversationPolicyService({
				database: () => database,
				host: () => undefined,
				logger,
			});
			const memory = new MemoryService({
				database: () => database,
				logger,
				policyService,
			});
			await memory.vfs.patch({
				actorId: "user-rt-1",
				actorKind: "user",
				content: "# Status Style\n\nOperator prefers concise Mandarin status confirmations.\n",
				operation: "create",
				path: "/chat/preferences/status-style.md",
				pinned: true,
				sessionId: "conv-rt-1",
				summary: "Operator prefers concise Mandarin status confirmations.",
			});

			const t0 = performance.now();
			const promptCtx = await resolveRealtimePromptWithSnapshot({
				authChain: makeFrozenAuth({ chatKind: "webui", userId: "user-rt-1" }),
				memory: () => memory,
				promptInput: {
					conversationId: "durable-rt-1",
					modelId: "gemini-live-duplex-1",
					providerId: "google",
					targetId: null,
				},
			});
			const elapsed = performance.now() - t0;
			expect(elapsed).toBeLessThan(50);
			expect(promptCtx.memorySnapshotXml).toContain("concise Mandarin status confirmations");

			const archivedCount = await archiveRealtimeTranscript({
				conversationId: "durable-rt-1",
				memory,
				realtimeSessionId: "rts_test_01",
				turns: [
					{ role: "user", text: "请把构建超时调整到 180 秒" },
					{ role: "tool", text: '{"ok":true,"timeoutSec":180}', toolName: "realtime_device_act" },
				],
			});
			expect(archivedCount).toBe(2);

			const hits = await memory.searchEpisodes({
				query: "180",
				sessionId: "conv-rt-1",
			});
			expect(hits.length).toBeGreaterThanOrEqual(1);
			expect(hits.some((h) => h.surface === "realtime")).toBe(true);
		} finally {
			database.$client.close();
		}
	});
});
