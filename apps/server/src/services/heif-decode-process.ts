import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";

/**
 * Child process entry: `bun heif-decode-process.ts <input> [<raw RGBA output>]`.
 *
 * Prints `{ width, height }` of the primary image with its rotation applied, and writes the pixels
 * when an output path is given. libheif decodes synchronously and keeps its WebAssembly memory, so
 * it runs outside the server, where a damaged file can neither block nor crash other chats.
 */

/** Large enough for a 48-megapixel phone photo. */
const MAX_PIXELS = 50_000_000;

interface HeifImage {
	display(
		target: { readonly data: Uint8ClampedArray; readonly height: number; readonly width: number },
		done: (result: unknown) => void,
	): void;
	get_height(): number;
	get_width(): number;
	is_primary(): boolean;
}

const libheif = createRequire(import.meta.url)("libheif-js/wasm-bundle") as {
	readonly HeifDecoder: new () => { decode(bytes: Uint8Array): readonly HeifImage[] };
};

const [input, output] = process.argv.slice(2);
if (input === undefined) throw new Error("input path is required");
const images = new libheif.HeifDecoder().decode(await readFile(input));
const image = images.find((candidate) => candidate.is_primary()) ?? images[0];
if (image === undefined) throw new Error("no image found");
const width = image.get_width();
const height = image.get_height();
if (width * height > MAX_PIXELS) throw new Error(`image exceeds ${MAX_PIXELS} pixels`);
if (output !== undefined) {
	const data = new Uint8ClampedArray(width * height * 4);
	await new Promise<void>((resolve, reject) => {
		image.display({ data, height, width }, (result) => {
			if (result === null || result === undefined) reject(new Error("image data is damaged"));
			else resolve();
		});
	});
	await writeFile(output, data);
}
console.log(JSON.stringify({ height, width }));
