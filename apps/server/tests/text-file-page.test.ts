import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolPolicyGate } from "@tsukaima/core";
import { createLogger } from "../src/logging.ts";
import { createAdminHostToolRegistration } from "../src/services/admin-host-tool.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { readTextFilePage, type TextFilePage } from "../src/services/text-file-page.ts";

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0)) {
		await fs.rm(directory, { force: true, recursive: true });
	}
});

async function createRoot(content: string): Promise<{ path: string; root: string }> {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-text-page-"));
	directories.push(root);
	const path = join(root, "file.txt");
	await fs.writeFile(path, content);
	return { path, root };
}

async function readPage(content: string, offset: number, maxBytes: number): Promise<TextFilePage> {
	const { path } = await createRoot(content);
	const handle = await fs.open(path, "r");
	try {
		return await readTextFilePage(handle, {
			maxBytes,
			offset,
			sizeBytes: Buffer.byteLength(content),
		});
	} finally {
		await handle.close();
	}
}

async function readAll(content: string, maxBytes: number): Promise<TextFilePage[]> {
	const pages: TextFilePage[] = [];
	for (let offset: number | undefined = 0; offset !== undefined;) {
		const page: TextFilePage = await readPage(content, offset, maxBytes);
		pages.push(page);
		offset = page.nextOffset;
		if (pages.length > 200) throw new Error("reading does not advance");
	}
	return pages;
}

describe("text file pages", () => {
	test("pages join to the original text without splitting a character", async () => {
		const contents = [
			"例えば🎐かな".repeat(20),
			`${"short line\n".repeat(30)}no final line break`,
			`${"x".repeat(100)}\n${"例".repeat(40)}\n`,
			"plain",
			"",
		];
		for (const content of contents) {
			for (const maxBytes of [1, 7, 64, 10_000]) {
				const pages = await readAll(content, maxBytes);
				expect(pages.map((page) => page.content).join("")).toBe(content);
				expect(pages.at(-1)).toMatchObject({ truncated: false });
			}
		}
	});

	test("ends a page at a line break that is close to the limit", async () => {
		const page = await readPage("first line\nsecond line\nthird line\n", 0, 30);
		expect(page).toMatchObject({ content: "first line\nsecond line\n", nextOffset: 23 });
	});

	test("accepts offsets from the end and inside a character", async () => {
		expect(await readPage("one\ntwo\nthree", -5, 100)).toMatchObject({
			content: "three",
			offset: 8,
			truncated: false,
		});
		expect((await readPage("short", -100, 100)).content).toBe("short");
		// Offset 1 is the second byte of a three-byte character.
		expect(await readPage("例え", 1, 100)).toMatchObject({ content: "え", offset: 3 });
		await expect(readPage("short", 6, 100)).rejects.toThrow("past the end of the file (5 bytes)");
	});

	test("admin_host pages through a file larger than its largest read", async () => {
		const line = `${"synthetic log line ".repeat(5)}\n`;
		const content = line.repeat(Math.ceil((1.5 * 1024 * 1024) / line.length));
		const { root } = await createRoot(content);
		const tool = createAdminHostToolRegistration({
			allowedRoots: [root],
			gate: new ToolPolicyGate(),
			logger: createLogger({ level: "error", sink: () => {} }),
			resolveAuthChain: async (conversationId) =>
				buildRootAuthChainFromCaller({
					caller: { chatKind: "webui", isAdmin: true },
					rootConversationId: conversationId,
					surface: "chat",
				}),
		});
		const read = async (args: Record<string, unknown>) => {
			const result = await tool.execute(
				{ action: "read", path: "file.txt", ...args },
				{ conversationId: "durable-text" } as unknown as Parameters<typeof tool.execute>[1],
				undefined,
			);
			return JSON.parse(result.output[0]?.text ?? "{}") as TextFilePage & { readonly ok: boolean };
		};
		expect((await read({})).bytes).toBeLessThanOrEqual(64 * 1024);
		const first = await read({ maxBytes: 100 * 1024 * 1024 });
		expect(first.bytes).toBeLessThanOrEqual(1024 * 1024);
		const second = await read({ maxBytes: 1024 * 1024, offset: first.nextOffset });
		expect(second.nextOffset).toBeUndefined();
		expect(first.content + second.content === content).toBe(true);
		expect((await read({ offset: -line.length })).content).toBe(line);
	});
});
