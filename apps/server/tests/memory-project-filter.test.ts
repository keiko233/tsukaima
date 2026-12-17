import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryListInputSchema } from "@tsukaima/contracts";
import {
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { MemoryService } from "../src/services/memory-service.ts";

const logger = createLogger({ level: "error" });
const now = () => new Date("2026-11-13T12:00:00.000Z");

const DEVICE_PAD_PROJECT = "goal-device-synthetic-pad";
const WORKFLOW_PROJECT = "goal-workflow-user-10001";

interface TestServices {
	readonly database: TsukaimaDatabase;
	readonly directory: string;
	readonly memory: MemoryService;
}

async function setup(): Promise<TestServices> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-memory-project-filter-"));
	let opened: TsukaimaDatabase | undefined;
	try {
		opened = await openDomainDatabase(join(directory, "domain.sqlite"));
		const database = opened;
		migrateDomainDatabase(database);
		const policy = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		const memory = new MemoryService({
			database: () => database,
			logger,
			now,
			policyService: policy,
		});
		return { database, directory, memory };
	} catch (error) {
		opened?.$client.close();
		await fs.rm(directory, { force: true, recursive: true });
		throw error;
	}
}

async function cleanup(services: TestServices): Promise<void> {
	try {
		services.database.$client.close();
	} finally {
		await fs.rm(services.directory, { force: true, recursive: true });
	}
}

function sortedIds(rows: readonly { readonly id: string }[]): string[] {
	return rows.map((row) => row.id).toSorted();
}

describe("memory project notebook filter", () => {
	test("filters the list by projectId without disturbing scope checks or the unfiltered list", async () => {
		const services = await setup();
		try {
			const { database, memory } = services;
			const conversationId = "synthetic-project-filter-conversation";
			await database.insert(conversations).values({
				durableConversationId: `durable-${conversationId}`,
				id: conversationId,
				kind: "private",
				title: conversationId,
			});

			const padPrimary = await memory.create({
				kind: "fact",
				projectId: DEVICE_PAD_PROJECT,
				scope: "project",
				summary: "Alpha synthetic notebook stores teal calibration readings",
			});
			const padSecondary = await memory.create({
				kind: "fact",
				projectId: DEVICE_PAD_PROJECT,
				scope: "project",
				summary: "Beta synthetic notebook archives firmware release hashes",
			});
			const workflow = await memory.create({
				kind: "fact",
				projectId: WORKFLOW_PROJECT,
				scope: "project",
				summary: "Gamma synthetic workflow requires staged approvals",
			});
			const conversation = await memory.create({
				conversationId,
				kind: "fact",
				scope: "conversation",
				summary: "Delta synthetic conversation summarizes the weekly review",
			});
			const global = await memory.create({
				kind: "fact",
				scope: "global",
				summary: "Epsilon synthetic global note prefers concise summaries",
			});

			const padIds = sortedIds([padPrimary.memory, padSecondary.memory]);

			const byProject = await memory.list({ projectId: DEVICE_PAD_PROJECT });
			expect(sortedIds(byProject)).toEqual(padIds);
			expect(byProject.every((row) => row.projectId === DEVICE_PAD_PROJECT)).toBe(true);

			const byProjectAndScope = await memory.list({
				projectId: DEVICE_PAD_PROJECT,
				scope: "project",
			});
			expect(sortedIds(byProjectAndScope)).toEqual(padIds);
			expect(await memory.list({ projectId: DEVICE_PAD_PROJECT, scope: "global" })).toEqual([]);

			expect(await memory.list({ projectId: "goal-missing-synthetic-pad" })).toEqual([]);

			expect(sortedIds(await memory.list())).toEqual(
				sortedIds([
					padPrimary.memory,
					padSecondary.memory,
					workflow.memory,
					conversation.memory,
					global.memory,
				]),
			);
		} finally {
			await cleanup(services);
		}
	});

	test("validates projectId on memoryListInputSchema while remaining strict", () => {
		expect(
			memoryListInputSchema.parse({ projectId: DEVICE_PAD_PROJECT, scope: "project" }),
		).toEqual({ projectId: DEVICE_PAD_PROJECT, scope: "project" });

		const maxLength = "p".repeat(128);
		expect(memoryListInputSchema.parse({ projectId: maxLength })).toEqual({ projectId: maxLength });

		expect(memoryListInputSchema.safeParse({ projectId: "" }).success).toBe(false);
		expect(memoryListInputSchema.safeParse({ projectId: "p".repeat(129) }).success).toBe(false);
		expect(
			memoryListInputSchema.safeParse({ projectId: DEVICE_PAD_PROJECT, unexpected: true }).success,
		).toBe(false);
		expect(memoryListInputSchema.safeParse({ unexpected: true }).success).toBe(false);
	});
});
