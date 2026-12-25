import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolPolicyGate } from "@tsukaima/core";
import { createLogger } from "../src/logging.ts";
import { createAdminHostToolRegistration } from "../src/services/admin-host-tool.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { readPdfPages } from "../src/services/pdf-pages.ts";

/** CI installs Poppler; a developer machine without it skips the tests that need it. */
const testWithPoppler = test.skipIf(process.env.CI === undefined && !Bun.which("pdftotext"));

// Every read starts several processes, which is slow on a busy machine.
setDefaultTimeout(30_000);

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0)) {
		await fs.rm(directory, { force: true, recursive: true });
	}
});

function writePdf(objects: readonly string[]): Buffer {
	let body = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = body.length;
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, "0")} 00000 n \n`;
	});
	const size = objects.length + 1;
	return Buffer.from(
		`${body}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${body.length}\n%%EOF`,
	);
}

const stream = (content: string) => `<</Length ${content.length}>>stream\n${content}\nendstream`;

/** Builds a PDF with one page per entry; an empty entry draws a box and no text. */
function createPdf(pages: readonly (readonly string[])[]): Buffer {
	return writePdf([
		"<</Type/Catalog/Pages 2 0 R>>",
		`<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}]>>`,
		"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
		...pages.flatMap((lines, index) => [
			`<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + index * 2} 0 R>>`,
			stream(
				lines.length === 0
					? "20 20 100 100 re f"
					: `BT /F1 12 Tf 14 TL 20 700 Td ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`,
			),
		]),
	]);
}

describe("PDF pages", () => {
	testWithPoppler("returns consecutive text pages and renders a page without text", async () => {
		const pdf = createPdf([["First page"], ["Second page"], [], ["Fourth page"]]);
		const start = await readPdfPages(pdf, { maxTextBytes: 10_000, page: 1 });
		expect(start).toMatchObject({ firstPage: 1, lastPage: 2, nextPage: 3, pageCount: 4 });
		expect(start.content).toContain("--- Page 1 ---");
		expect(start.content).toContain("Second page");
		expect(start.image).toBeUndefined();

		const scanned = await readPdfPages(pdf, { maxTextBytes: 10_000, page: 3 });
		expect(scanned).toMatchObject({ content: "", firstPage: 3, lastPage: 3, nextPage: 4 });
		expect([...scanned.image!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

		const end = await readPdfPages(pdf, { maxTextBytes: 10_000, page: 4 });
		expect(end.content).toContain("Fourth page");
		expect(end.nextPage).toBeUndefined();
	});

	test.skipIf(process.env.CI === undefined && !existsSync("/usr/share/poppler/cMap"))(
		"reads Chinese text whose font is not embedded",
		async () => {
			const pdf = writePdf([
				"<</Type/Catalog/Pages 2 0 R>>",
				"<</Type/Pages/Count 1/Kids[3 0 R]>>",
				"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 4 0 R>>>>/Contents 7 0 R>>",
				"<</Type/Font/Subtype/Type0/BaseFont/STSong-Light/Encoding/GBK-EUC-H/DescendantFonts[5 0 R]>>",
				"<</Type/Font/Subtype/CIDFontType0/BaseFont/STSong-Light/CIDSystemInfo<</Registry(Adobe)/Ordering(GB1)/Supplement 4>>/FontDescriptor 6 0 R>>",
				"<</Type/FontDescriptor/FontName/STSong-Light/Flags 4/FontBBox[0 0 1000 1000]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80>>",
				// "你好世界" in GBK.
				stream("BT /F1 24 Tf 50 100 Td <c4e3bac3cac0bde7> Tj ET"),
			]);
			const read = await readPdfPages(pdf, { maxTextBytes: 1_000, page: 1 });
			expect(read.content.replaceAll(" ", "")).toContain("你好世界");
		},
	);

	testWithPoppler("splits at page borders when the text budget is used up", async () => {
		const page = Array.from({ length: 20 }, (_, index) => `line ${index} ${"x".repeat(40)}`);
		const pdf = createPdf([page, page, page]);
		const two = await readPdfPages(pdf, { maxTextBytes: 2_500, page: 1 });
		expect(two).toMatchObject({ lastPage: 2, nextPage: 3, truncated: false });
		const cut = await readPdfPages(pdf, { maxTextBytes: 300, page: 2 });
		expect(cut).toMatchObject({ firstPage: 2, lastPage: 2, nextPage: 3, truncated: true });
		expect(Buffer.byteLength(cut.content)).toBeLessThanOrEqual(300);
	});

	testWithPoppler("rejects a page after the end and a damaged file", async () => {
		const pdf = createPdf([["Only page"]]);
		await expect(readPdfPages(pdf, { maxTextBytes: 1_000, page: 2 })).rejects.toThrow(
			"page 2 does not exist; the document has 1 pages",
		);
		await expect(
			readPdfPages(Buffer.from("%PDF-1.7\n"), { maxTextBytes: 1_000, page: 1 }),
		).rejects.toThrow();
	});

	testWithPoppler("admin_host reads a PDF page by page", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-pdf-read-"));
		directories.push(root);
		await fs.writeFile(join(root, "report.pdf"), createPdf([["Quarterly"], [], ["Appendix"]]));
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
		const read = async (page?: number) => {
			const result = await tool.execute(
				{ action: "read", path: "report.pdf", ...(page === undefined ? {} : { page }) },
				{ conversationId: "durable-pdf" } as unknown as Parameters<typeof tool.execute>[1],
				undefined,
			);
			return {
				attachments: result.output.slice(1).map((part) => part.type),
				payload: JSON.parse(result.output[0]?.text ?? "{}") as Record<string, unknown>,
			};
		};
		const first = await read();
		expect(first.attachments).toEqual([]);
		expect(first.payload).toMatchObject({ ok: true, pdf: { nextPage: 2, pageCount: 3 } });
		expect(JSON.stringify(first.payload.pdf)).toContain("Quarterly");
		expect(first.payload.note).toContain("Continue with page=2");

		const second = await read(2);
		expect(second.attachments).toEqual(["image"]);
		expect(second.payload.note).toContain("attached as an image");

		expect((await read(9)).payload.note).toContain("page 9 does not exist");
	});
});
