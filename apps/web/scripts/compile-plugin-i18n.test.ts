import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compileTargetsSafely,
	inlangPluginCachePath,
	isValidPluginSource,
	loadValidatedPluginModule,
	parseJsDelivrNpmUrl,
	resolveLocalPluginModule,
	withLocalPlugins,
} from "./compile-plugin-i18n-lib.ts";

const PLUGIN_URL = "https://cdn.jsdelivr.net/npm/@inlang/plugin-message-format@4.5.0/dist/index.js";

describe("compile-plugin-i18n helpers", () => {
	test("parseJsDelivrNpmUrl parses scoped and unscoped npm CDN URLs", () => {
		expect(parseJsDelivrNpmUrl(PLUGIN_URL)).toEqual({
			packageName: "@inlang/plugin-message-format",
			subpath: "dist/index.js",
		});
		expect(parseJsDelivrNpmUrl("https://cdn.jsdelivr.net/npm/example-pkg@1.2.3/index.js")).toEqual({
			packageName: "example-pkg",
			subpath: "index.js",
		});
		expect(parseJsDelivrNpmUrl("https://example.com/plugin.js")).toBeUndefined();
	});

	test("resolveLocalPluginModule prefers installed node_modules resolution", () => {
		const resolved = resolveLocalPluginModule(
			PLUGIN_URL,
			(specifier) => `/node_modules/${specifier}/dist/index.js`,
		);
		expect(resolved).toBe("/node_modules/@inlang/plugin-message-format/dist/index.js");
		expect(
			resolveLocalPluginModule(PLUGIN_URL, (specifier) => `/node_modules/${specifier}/other.js`),
		).toBeUndefined();
	});

	test("withLocalPlugins serves installed plugins and passes other requests through", async () => {
		const requested: string[] = [];
		const patched = withLocalPlugins((async (input: string | URL | Request) => {
			requested.push(String(input));
			return new Response("network");
		}) as typeof fetch);
		const plugin = await (await patched(PLUGIN_URL)).text();
		expect(isValidPluginSource(plugin)).toBe(true);
		expect(await (await patched("https://example.com/other.js")).text()).toBe("network");
		expect(requested).toEqual(["https://example.com/other.js"]);
	});

	test("isValidPluginSource rejects empty bodies and HTML challenge pages", () => {
		expect(isValidPluginSource("export default {};", "text/javascript")).toBe(true);
		expect(isValidPluginSource("", "text/javascript")).toBe(false);
		expect(isValidPluginSource("<!DOCTYPE html><html>challenge</html>", "text/html")).toBe(false);
		expect(isValidPluginSource("<html>blocked</html>", "text/javascript")).toBe(false);
	});

	test("loadValidatedPluginModule uses local module without fetching", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-i18n-local-"));
		try {
			const localFile = join(dir, "dist", "index.js");
			await mkdir(join(dir, "dist"));
			await writeFile(localFile, "export default { key: 'local' };", "utf8");
			let fetched = false;
			const result = await loadValidatedPluginModule(PLUGIN_URL, join(dir, "project.inlang"), {
				fetchImpl: (async () => {
					fetched = true;
					throw new Error("fetch should not be called");
				}) as typeof fetch,
				resolveModule: () => localFile,
			});
			expect(fetched).toBe(false);
			expect(result.origin).toBe("local");
			expect(result.source).toContain("local");
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("failed or HTML CDN fetch fails loudly and preserves existing good cache", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-i18n-cache-"));
		try {
			const projectDir = join(dir, "project.inlang");
			const cachePath = inlangPluginCachePath(projectDir, PLUGIN_URL);
			await mkdir(join(projectDir, "cache", "plugins"), { recursive: true });
			const goodCache = "export default { key: 'good-cache' };";
			await writeFile(cachePath, goodCache, "utf8");

			await expect(
				loadValidatedPluginModule(PLUGIN_URL, projectDir, {
					fetchImpl: (async () =>
						new Response("<!DOCTYPE html><html>Just a moment...</html>", {
							headers: { "content-type": "text/html" },
							status: 200,
						})) as typeof fetch,
					resolveModule: () => {
						throw new Error("not installed");
					},
				}),
			).rejects.toThrow("Invalid i18n plugin response");
			expect(await readFile(cachePath, "utf8")).toBe(goodCache);

			await expect(
				loadValidatedPluginModule(PLUGIN_URL, projectDir, {
					fetchImpl: (async () =>
						new Response("gateway error", {
							status: 503,
							statusText: "Service Unavailable",
						})) as typeof fetch,
					resolveModule: () => {
						throw new Error("not installed");
					},
				}),
			).rejects.toThrow("HTTP 503");
			expect(await readFile(cachePath, "utf8")).toBe(goodCache);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("compileTargetsSafely never overwrites existing output when CDN fails or catalog is empty", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-i18n-compile-"));
		try {
			const projectDir = join(dir, "project.inlang");
			const messagesDir = join(dir, "messages");
			const outdir = join(dir, "src", "paraglide");
			await mkdir(projectDir, { recursive: true });
			await mkdir(messagesDir, { recursive: true });
			await mkdir(outdir, { recursive: true });
			await writeFile(
				join(projectDir, "settings.json"),
				JSON.stringify({
					baseLocale: "en",
					modules: [PLUGIN_URL],
					"plugin.inlang.messageFormat": { pathPattern: "./messages/{locale}.json" },
				}),
				"utf8",
			);
			await writeFile(join(messagesDir, "en.json"), JSON.stringify({ hello: "Hello" }), "utf8");
			await writeFile(join(outdir, "messages.js"), "export const hello = () => 'Hello';\n", "utf8");

			const target = {
				emitGitIgnore: false,
				label: "synthetic",
				outdir,
				project: projectDir,
				strategy: ["baseLocale" as const],
			};

			await expect(
				compileTargetsSafely([target], {
					compileFn: async () => undefined,
					deps: {
						fetchImpl: (async () =>
							new Response("<html>blocked</html>", {
								headers: { "content-type": "text/html" },
								status: 200,
							})) as typeof fetch,
						resolveModule: () => {
							throw new Error("not installed");
						},
					},
				}),
			).rejects.toThrow("Invalid i18n plugin response");
			expect(await readFile(join(outdir, "messages.js"), "utf8")).toContain("hello");

			await expect(
				compileTargetsSafely([target], {
					compileFn: async (opts) => {
						await mkdir(opts.outdir, { recursive: true });
						await writeFile(join(opts.outdir, "messages.js"), "// empty\n", "utf8");
					},
					deps: {
						fetchImpl: (async () =>
							new Response("export default {};", {
								headers: { "content-type": "text/javascript" },
								status: 200,
							})) as typeof fetch,
						resolveModule: () => {
							throw new Error("not installed");
						},
					},
				}),
			).rejects.toThrow("empty catalog");
			expect(await readFile(join(outdir, "messages.js"), "utf8")).toContain("hello");
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});
});
