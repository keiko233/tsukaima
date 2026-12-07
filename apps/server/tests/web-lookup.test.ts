import { describe, expect, test } from "bun:test";
import {
	htmlToText,
	readWebLookupSettings,
	readWebPage,
	splitCitations,
	WEB_LOOKUP_FETCH_BINDING,
} from "../src/plugins/web-lookup.ts";
import type { MediaFetchTransport } from "../src/services/media-fetch-guard.ts";

const publicResolver = async () => ["93.184.216.34"];

function settingsWith(
	overrides: Record<string, unknown> = {},
	fetchOptions: { resolve?: typeof publicResolver; transport?: MediaFetchTransport } = {},
) {
	return readWebLookupSettings(
		{ baseUrl: "https://lookup.example/v1", model: "m", ...overrides },
		{
			resolve: publicResolver,
			...fetchOptions,
		},
	);
}

const htmlTransport: MediaFetchTransport = async () =>
	new Response("<html><body><p>Synthetic page body</p></body></html>", {
		headers: { "content-type": "text/html; charset=utf-8" },
		status: 200,
	});

const imageTransport: MediaFetchTransport = async () =>
	new Response(new Uint8Array([1, 2, 3]), {
		headers: { "content-type": "image/png" },
		status: 200,
	});

describe("readWebLookupSettings", () => {
	test("falls back to safe defaults and clamps out-of-range values", () => {
		const defaults = readWebLookupSettings({});
		expect(defaults).toMatchObject({ cacheTtlMs: 3_600_000, enabled: true, searchLimit: 5 });
		expect(defaults.baseUrl).toBeUndefined();
		expect(defaults.model).toBeUndefined();

		const clamped = readWebLookupSettings({
			cacheTtlSeconds: 999_999,
			enabled: "false",
			searchLimit: 0,
			timeoutSeconds: 1,
		});
		expect(clamped).toMatchObject({
			cacheTtlMs: 86_400_000,
			enabled: false,
			searchLimit: 1,
			timeoutMs: 5_000,
		});
	});

	test("treats blank configuration values as unset", () => {
		const settings = readWebLookupSettings({ apiKey: "   ", baseUrl: "", model: "\n" });
		expect(settings.apiKey).toBeUndefined();
		expect(settings.baseUrl).toBeUndefined();
		expect(settings.model).toBeUndefined();
	});
});

describe("splitCitations", () => {
	test("separates a trailing sources line from the answer", () => {
		const result = splitCitations(
			"A short origin story.\nSources: https://a.example/x, https://b.example/y",
		);
		expect(result.answer).toBe("A short origin story.");
		expect(result.citations).toEqual(["https://a.example/x", "https://b.example/y"]);
	});

	test("keeps the answer intact when there are no sources", () => {
		expect(splitCitations("Nobody knows.\nSources: none")).toEqual({
			answer: "Nobody knows.",
			citations: [],
		});
		expect(splitCitations("No sources line at all.")).toEqual({
			answer: "No sources line at all.",
			citations: [],
		});
	});

	test("ignores non-URL tokens in the sources line", () => {
		const result = splitCitations("Answer.\nSources: see https://a.example/x and also 知乎");
		expect(result.citations).toEqual(["https://a.example/x"]);
	});
});

describe("htmlToText", () => {
	test("drops scripts and markup and decodes entities", () => {
		const html = [
			"<html><head><style>p{color:red}</style><script>var x = 1 < 2;</script></head>",
			"<body><h1>Title</h1><p>First&nbsp;&amp; second</p><p>Second &lt;line&gt;</p></body></html>",
		].join("");
		const text = htmlToText(html);
		expect(text).not.toContain("var x");
		expect(text).not.toContain("color:red");
		expect(text).not.toContain("<p>");
		expect(text).toContain("Title");
		expect(text).toContain("First & second");
		expect(text).toContain("Second <line>");
	});
});

describe("readWebPage", () => {
	test("reads a public HTML page as plain text", async () => {
		const page = await readWebPage(
			settingsWith({}, { transport: htmlTransport }),
			"https://example.com/term",
		);
		expect(page.finalUrl).toBe("https://example.com/term");
		expect(page.text).toBe("Synthetic page body");
	});

	test("refuses private and non-http destinations before connecting", async () => {
		let connected = false;
		const transport: MediaFetchTransport = async () => {
			connected = true;
			return new Response("nope", { headers: { "content-type": "text/plain" }, status: 200 });
		};
		const settings = settingsWith({}, { transport });
		for (const url of [
			"http://127.0.0.1/admin",
			"http://169.254.169.254/latest/meta-data",
			"file:///etc/passwd",
		]) {
			await expect(readWebPage(settings, url)).rejects.toThrow();
		}
		expect(connected).toBe(false);
	});

	test("rejects content types that are not readable pages", async () => {
		await expect(
			readWebPage(settingsWith({}, { transport: imageTransport }), "https://example.com/a.png"),
		).rejects.toThrow();
	});
});

describe("web lookup plugin surface", () => {
	test("registers both lookup tools for the chat surface", async () => {
		const { webLookupPlugin } = await import("../src/plugins/web-lookup.ts");
		const registered: { name: string; policy?: { surface?: string }; lazy?: boolean }[] = [];
		await webLookupPlugin.setup({
			logger: { debug() {}, error() {}, info() {}, trace() {}, warn() {} },
			tools: {
				list: () => [],
				register: (tool: { name: string; policy?: { surface?: string }; lazy?: boolean }) => {
					registered.push(tool);
				},
				unregister: () => {},
			},
		} as never);
		expect(registered.map((tool) => tool.name)).toEqual(["web-lookup.search", "web-lookup.read"]);
		for (const tool of registered) {
			expect(tool.policy?.surface).toBe("chat");
			expect(tool.lazy).not.toBe(true);
		}
	});

	test("declares the fetch binding name plugins resolve their transport through", () => {
		expect(WEB_LOOKUP_FETCH_BINDING).toBe("tsukaima.webLookup.fetch");
	});
});
