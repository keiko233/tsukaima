import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const SAMPLE_PNG_BYTES = Buffer.from(
	[
		"89504e470d0a1a0a0000000d4948445200000001",
		"0000000108060000001f15c4890000000d494441",
		"5478da63fccfc0500f000485018084a98c210000",
		"000049454e44ae426082",
	].join(""),
	"hex",
);

const tools = [
	{
		description: "Read a staged input file and report its sha256 and byte length",
		inputSchema: {
			properties: {
				imagePath: { type: "string" },
				media_id: { type: "string" },
				note: { type: "string" },
			},
			type: "object",
		},
		name: "inspect_file",
	},
	{
		description: "Read an input image and return a base64 PNG image block",
		inputSchema: {
			properties: {
				inputPath: { type: "string" },
			},
			type: "object",
		},
		name: "render_inline",
	},
	{
		description: "Write a synthetic PNG file into outputDir and return its local path",
		inputSchema: {
			properties: {
				outputDir: { type: "string" },
				responseFormat: { type: "string" },
			},
			required: ["outputDir"],
			type: "object",
		},
		name: "render_file",
	},
	{
		description: "Verify the staged file exists, then fail with isError",
		inputSchema: {
			properties: {
				imagePath: { type: "string" },
			},
			required: ["imagePath"],
			type: "object",
		},
		name: "fail_with_file",
	},
] as const;

const server = new Server(
	{ name: "mcp-media-fixture", version: "1.0.0" },
	{ capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools] }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
	const name = request.params.name;
	const args = (request.params.arguments ?? {}) as Record<string, unknown>;

	if (name === "inspect_file") {
		const target =
			typeof args.imagePath === "string"
				? args.imagePath
				: typeof args.media_id === "string"
					? args.media_id
					: "";
		const bytes = await readFile(target);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		return {
			content: [
				{
					text: JSON.stringify({
						byteLength: bytes.byteLength,
						note: args.note ?? null,
						path: target,
						sha256,
					}),
					type: "text",
				},
			],
		};
	}

	if (name === "render_inline") {
		if (typeof args.inputPath === "string" && args.inputPath.length > 0) {
			await readFile(args.inputPath);
		}
		return {
			content: [
				{ text: "rendered inline image", type: "text" },
				{
					data: SAMPLE_PNG_BYTES.toString("base64"),
					mimeType: "image/png",
					type: "image",
				},
			],
		};
	}

	if (name === "render_file") {
		const outputDir = String(args.outputDir ?? "");
		const outPath = join(outputDir, "generated-out.png");
		await writeFile(outPath, SAMPLE_PNG_BYTES);
		const format = args.responseFormat === "json" ? "json" : "text";
		return {
			content: [
				{
					text:
						format === "json"
							? JSON.stringify({ outputPath: outPath, status: "ok" })
							: `Generated image saved at ${outPath}`,
					type: "text",
				},
			],
		};
	}

	if (name === "fail_with_file") {
		const target = String(args.imagePath ?? "");
		const bytes = await readFile(target);
		return {
			content: [
				{
					text: `Read ${bytes.byteLength} bytes from ${target} before failing`,
					type: "text",
				},
			],
			isError: true,
		};
	}

	throw new Error(`Unknown mock tool ${name}`);
});

await server.connect(new StdioServerTransport());
