import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMediaProcess } from "./media-process.ts";

/** Pages extracted per read; the text budget usually ends a read earlier. */
const MAX_PAGES_PER_READ = 50;
/** Longer edge of a page rendered as an image, large enough for body text to stay readable. */
const PAGE_IMAGE_EDGE = 1_800;

export interface PdfPages {
	/** Text of the pages, or empty when `image` shows the page instead. */
	readonly content: string;
	readonly firstPage: number;
	/** JPEG of `firstPage`, given when that page has no text, as in a scanned document. */
	readonly image?: Uint8Array;
	readonly lastPage: number;
	/** Page to continue from, absent after the last page. */
	readonly nextPage?: number;
	readonly pageCount: number;
	/** Whether a single page was longer than the whole budget and lost its end. */
	readonly truncated: boolean;
}

/** Cuts UTF-8 text to a byte limit without splitting a character. */
function cutText(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text);
	if (bytes.byteLength <= maxBytes) return text;
	return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

/**
 * Reads consecutive pages of a PDF, starting at `page`, up to `maxTextBytes` of text. A page
 * without text is rendered as an image and returned on its own. Needs Poppler; throws when it is
 * missing or cannot open the file, for example because of a password.
 */
export async function readPdfPages(
	bytes: Uint8Array,
	options: { readonly maxTextBytes: number; readonly page: number },
): Promise<PdfPages> {
	if (Bun.which("pdftotext") === null) throw new Error("Poppler is not installed");
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-pdf-"));
	try {
		const input = join(directory, "input.pdf");
		await writeFile(input, bytes);
		const info = await runMediaProcess("pdfinfo", [input], directory);
		const pageCount = Number(/^Pages:\s+(\d+)$/mu.exec(info)?.[1] ?? 0);
		const firstPage = options.page;
		if (firstPage > pageCount) {
			throw new Error(`page ${firstPage} does not exist; the document has ${pageCount} pages`);
		}
		const range = (last: number) => ["-f", String(firstPage), "-l", String(last)];
		const output = join(directory, "output.txt");
		const lastExtracted = Math.min(pageCount, firstPage + MAX_PAGES_PER_READ - 1);
		await runMediaProcess(
			"pdftotext",
			["-q", "-layout", "-enc", "UTF-8", ...range(lastExtracted), input, output],
			directory,
		);
		// Every page ends with a form feed, so the split leaves one empty entry at the end.
		const texts = (await readFile(output, "utf8")).split("\f").slice(0, -1);
		const pages: string[] = [];
		let used = 0;
		for (const [index, raw] of texts.entries()) {
			const text = raw.trimEnd();
			if (text.trim().length === 0) break;
			const page = `--- Page ${firstPage + index} ---\n${text}\n`;
			const size = Buffer.byteLength(page);
			if (pages.length > 0 && used + size > options.maxTextBytes) break;
			pages.push(page);
			used += size;
		}
		const result = (lastPage: number) => ({
			firstPage,
			lastPage,
			...(lastPage < pageCount ? { nextPage: lastPage + 1 } : {}),
			pageCount,
		});
		if (pages.length > 0) {
			return {
				...result(firstPage + pages.length - 1),
				content: cutText(pages.join("\n"), options.maxTextBytes),
				truncated: pages.length === 1 && used > options.maxTextBytes,
			};
		}
		const image = join(directory, "page");
		await runMediaProcess(
			"pdftoppm",
			[
				"-q",
				"-jpeg",
				"-singlefile",
				"-scale-to",
				String(PAGE_IMAGE_EDGE),
				...range(firstPage),
				input,
				image,
			],
			directory,
		);
		return {
			...result(firstPage),
			content: "",
			image: await readFile(`${image}.jpg`),
			truncated: false,
		};
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}
