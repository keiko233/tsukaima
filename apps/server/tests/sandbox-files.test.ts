import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatObjects,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import type { Logger } from "../src/logging.ts";
import { MediaService } from "../src/services/media-service.ts";
import {
	SANDBOX_INPUT_MAX_FILES,
	SANDBOX_INPUT_MAX_TOTAL_BYTES,
	SANDBOX_OUTPUT_MAX_FILES,
	SANDBOX_OUTPUT_MAX_FILE_BYTES,
	collectSandboxOutputs,
	stageSandboxInputs,
} from "../src/services/sandbox-files.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

interface SyntheticSession {
	readonly chatId: string;
	readonly sessionId: string;
}

interface SandboxFixture {
	readonly database: TsukaimaDatabase;
	readonly logger: Logger;
	readonly media: MediaService;
	readonly sandboxPath: string;
}

async function createFixture(): Promise<SandboxFixture> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-sandbox-files-"));
	directories.push(directory);
	const sandboxPath = join(directory, "sandbox");
	await fs.mkdir(sandboxPath, { recursive: true });
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const media = new MediaService({
		blobsDir: join(directory, "blobs"),
		database: () => database,
	});
	return {
		database,
		logger: createLogger({ level: "error", sink: () => {} }),
		media,
		sandboxPath,
	};
}

async function createSession(
	database: TsukaimaDatabase,
	kind: "group" | "private",
): Promise<SyntheticSession> {
	const now = new Date().toISOString();
	const chatId = crypto.randomUUID();
	const sessionId = crypto.randomUUID();
	await database.insert(chatObjects).values({
		createdAt: now,
		id: chatId,
		kind,
		title: "Synthetic sandbox files chat",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId: `durable-${sessionId}`,
		id: sessionId,
		kind,
		title: "Synthetic sandbox files session",
		updatedAt: now,
	});
	return { chatId, sessionId };
}

async function insertAttachment(
	database: TsukaimaDatabase,
	session: SyntheticSession,
	input: {
		readonly direction: "inbound" | "outbound" | "system";
		readonly fileName?: string;
		readonly mediaId: string;
		readonly occurredAt?: string;
		readonly senderExternalId?: string;
		readonly type?: "file" | "image" | "video" | "audio";
	},
): Promise<void> {
	const occurredAt = input.occurredAt ?? new Date().toISOString();
	await database.insert(messages).values({
		chatObjectId: session.chatId,
		contentText: "synthetic attachment",
		conversationId: session.sessionId,
		direction: input.direction,
		id: crypto.randomUUID(),
		ingestedAt: occurredAt,
		kind: "onebot-v11",
		occurredAt,
		partsJson: JSON.stringify([
			{
				...(input.fileName === undefined ? {} : { fileName: input.fileName }),
				mediaId: input.mediaId,
				type: input.type ?? "file",
			},
		]),
		...(input.senderExternalId === undefined ? {} : { senderExternalId: input.senderExternalId }),
		updatedAt: occurredAt,
	});
}

async function storeMedia(
	media: MediaService,
	input: {
		readonly bytes: string;
		readonly kind: "file" | "image";
		readonly mimeType: string;
		readonly source: "channel" | "generated";
	},
) {
	return await media.store({
		bytes: new TextEncoder().encode(input.bytes),
		kind: input.kind,
		mimeType: input.mimeType,
		source: input.source,
	});
}

describe("sandbox-files", () => {
	test("exports the widened sandbox file limits", () => {
		expect(SANDBOX_INPUT_MAX_FILES).toBe(20);
		expect(SANDBOX_INPUT_MAX_TOTAL_BYTES).toBe(50 * 1024 * 1024);
		expect(SANDBOX_OUTPUT_MAX_FILES).toBe(20);
		expect(SANDBOX_OUTPUT_MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
	});

	test("stages media from inbound, outbound, and system messages only in the source session", async () => {
		const { database, logger, media, sandboxPath } = await createFixture();
		try {
			const parent = await createSession(database, "private");
			const other = await createSession(database, "private");
			const inbound = await storeMedia(media, {
				bytes: "synthetic inbound\n",
				kind: "file",
				mimeType: "text/plain",
				source: "channel",
			});
			const outbound = await storeMedia(media, {
				bytes: "synthetic outbound\n",
				kind: "file",
				mimeType: "application/json",
				source: "generated",
			});
			const system = await storeMedia(media, {
				bytes: "synthetic system\n",
				kind: "file",
				mimeType: "application/pdf",
				source: "generated",
			});
			const foreign = await storeMedia(media, {
				bytes: "synthetic foreign\n",
				kind: "file",
				mimeType: "text/plain",
				source: "channel",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				fileName: "inbound.txt",
				mediaId: inbound.id,
			});
			await insertAttachment(database, parent, {
				direction: "outbound",
				fileName: "outbound.json",
				mediaId: outbound.id,
			});
			await insertAttachment(database, parent, {
				direction: "system",
				fileName: "system.pdf",
				mediaId: system.id,
			});
			await insertAttachment(database, other, {
				direction: "inbound",
				fileName: "foreign.txt",
				mediaId: foreign.id,
			});

			const staged = await stageSandboxInputs({
				database,
				fileNames: ["system.pdf"],
				logger,
				media,
				mediaIds: [inbound.id, outbound.id, foreign.id],
				sandboxPath,
				sourceSessionId: parent.sessionId,
			});
			expect(staged.map((entry) => entry.name).toSorted()).toEqual([
				"inbound.txt",
				"outbound.json",
				"system.pdf",
			]);
			expect(await fs.readFile(join(sandboxPath, "inputs", "outbound.json"), "utf-8")).toContain(
				"synthetic outbound",
			);
			await expect(
				fs.readFile(join(sandboxPath, "inputs", "foreign.txt"), "utf-8"),
			).rejects.toThrow();
		} finally {
			database.$client.close();
		}
	});

	test("lets the owning conversation reuse sandbox outputs and rejects any other session", async () => {
		const fixture = await createFixture();
		const owner = await createSession(fixture.database, "group");
		const other = await createSession(fixture.database, "group");
		await fs.mkdir(join(fixture.sandboxPath, "output"));
		await fs.writeFile(join(fixture.sandboxPath, "output", "chart.png"), "synthetic chart");
		const [output] = await collectSandboxOutputs({
			logger: fixture.logger,
			media: fixture.media,
			ownerConversationId: `durable-${owner.sessionId}`,
			sandboxPath: fixture.sandboxPath,
			sandboxSessionId: "synthetic-sandbox",
		});
		if (output === undefined) throw new Error("sandbox output missing");
		const stage = async (sourceSessionId: string) =>
			await stageSandboxInputs({
				database: fixture.database,
				logger: fixture.logger,
				media: fixture.media,
				mediaIds: [output.mediaId],
				sandboxPath: fixture.sandboxPath,
				sourceSessionId,
			});
		expect(await stage(other.sessionId)).toEqual([]);
		expect(await stage(owner.sessionId)).toMatchObject([
			{ mediaId: output.mediaId, name: "chart.png" },
		]);
	});

	test("appends an inferred extension when the name has none and preserves existing extensions", async () => {
		const { database, logger, media, sandboxPath } = await createFixture();
		try {
			const parent = await createSession(database, "private");
			const unnamedImage = await storeMedia(media, {
				bytes: "synthetic image bytes\n",
				kind: "image",
				mimeType: "image/png",
				source: "channel",
			});
			const unnamedPdf = await storeMedia(media, {
				bytes: "synthetic pdf bytes\n",
				kind: "file",
				mimeType: "application/pdf",
				source: "generated",
			});
			const namedCsv = await storeMedia(media, {
				bytes: "synthetic,csv\n",
				kind: "file",
				mimeType: "text/csv",
				source: "channel",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				mediaId: unnamedImage.id,
			});
			await insertAttachment(database, parent, {
				direction: "outbound",
				mediaId: unnamedPdf.id,
			});
			await insertAttachment(database, parent, {
				direction: "system",
				fileName: "report.csv",
				mediaId: namedCsv.id,
			});

			const staged = await stageSandboxInputs({
				database,
				logger,
				media,
				mediaIds: [unnamedImage.id, unnamedPdf.id, namedCsv.id],
				sandboxPath,
				sourceSessionId: parent.sessionId,
			});
			expect(staged.map((entry) => entry.name).toSorted()).toEqual(
				[`${unnamedImage.id}.png`, `${unnamedPdf.id}.pdf`, "report.csv"].toSorted(),
			);
			expect(
				await fs.readFile(join(sandboxPath, "inputs", `${unnamedImage.id}.png`), "utf-8"),
			).toContain("synthetic image bytes");
		} finally {
			database.$client.close();
		}
	});

	test("auto-stages only recent inbound file parts from the caller", async () => {
		const { database, logger, media, sandboxPath } = await createFixture();
		try {
			const parent = await createSession(database, "group");
			const base = Date.now();
			const ownerFile = await storeMedia(media, {
				bytes: "synthetic owner file\n",
				kind: "file",
				mimeType: "text/plain",
				source: "channel",
			});
			const ownerImage = await storeMedia(media, {
				bytes: "synthetic owner image\n",
				kind: "image",
				mimeType: "image/png",
				source: "channel",
			});
			const otherFile = await storeMedia(media, {
				bytes: "synthetic other file\n",
				kind: "file",
				mimeType: "text/plain",
				source: "channel",
			});
			const outboundFile = await storeMedia(media, {
				bytes: "synthetic outbound file\n",
				kind: "file",
				mimeType: "text/plain",
				source: "generated",
			});
			await insertAttachment(database, parent, {
				direction: "outbound",
				fileName: "generated.txt",
				mediaId: outboundFile.id,
				occurredAt: new Date(base + 4_000).toISOString(),
				senderExternalId: "synthetic-owner",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				mediaId: ownerImage.id,
				occurredAt: new Date(base + 3_000).toISOString(),
				senderExternalId: "synthetic-owner",
				type: "image",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				fileName: "owner.txt",
				mediaId: ownerFile.id,
				occurredAt: new Date(base + 2_000).toISOString(),
				senderExternalId: "synthetic-owner",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				fileName: "other.txt",
				mediaId: otherFile.id,
				occurredAt: new Date(base + 1_000).toISOString(),
				senderExternalId: "synthetic-other",
			});

			const staged = await stageSandboxInputs({
				autoStageRecentFiles: true,
				database,
				logger,
				media,
				mediaIds: [],
				sandboxPath,
				senderPlatformId: "synthetic-owner",
				sourceSessionId: parent.sessionId,
			});
			expect(staged.map((entry) => entry.name)).toEqual(["owner.txt"]);
		} finally {
			database.$client.close();
		}
	});

	test("stages explicit video mediaIds and sniffs octet-stream MP4 headers to .mp4", async () => {
		const { database, logger, media, sandboxPath } = await createFixture();
		try {
			const parent = await createSession(database, "private");
			const mp4Header = new Uint8Array([
				0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
				0x00,
			]);
			const storedVideo = await media.store({
				bytes: mp4Header,
				kind: "video",
				mimeType: "application/octet-stream",
				source: "channel",
			});
			await insertAttachment(database, parent, {
				direction: "inbound",
				mediaId: storedVideo.id,
				senderExternalId: "synthetic-owner",
				type: "video",
			});

			const staged = await stageSandboxInputs({
				database,
				logger,
				media,
				mediaIds: [storedVideo.id],
				sandboxPath,
				sourceSessionId: parent.sessionId,
			});
			expect(staged).toHaveLength(1);
			expect(staged[0]?.name).toBe(`${storedVideo.id}.mp4`);
			expect(staged[0]?.mimeType).toBe("video/mp4");
		} finally {
			database.$client.close();
		}
	});
});
