import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const FNV_OFFSET = 14_695_981_039_346_656_037n;
const FNV_PRIME = 1_099_511_628_211n;

export interface InlangSettings {
	readonly baseLocale?: string;
	readonly modules?: readonly string[];
	readonly "plugin.inlang.messageFormat"?: {
		readonly pathPattern?: string | readonly string[];
	};
}

export interface CompileTarget {
	readonly emitGitIgnore: boolean;
	readonly label: string;
	readonly outdir: string;
	readonly project: string;
	readonly strategy: ("baseLocale" | "localStorage")[];
}

export interface PluginResolutionDeps {
	readonly fetchImpl?: typeof fetch;
	readonly resolveModule?: (specifier: string) => string;
}

export function inlangPluginCachePath(projectDir: string, moduleUri: string): string {
	const bytes = new TextEncoder().encode(moduleUri);
	const hash = bytes.reduce(
		(acc, byte) => BigInt.asUintN(64, (acc ^ BigInt(byte)) * FNV_PRIME),
		FNV_OFFSET,
	);
	return join(projectDir, "cache", "plugins", hash.toString(36));
}

export function parseJsDelivrNpmUrl(
	uri: string,
): { readonly packageName: string; readonly subpath: string } | undefined {
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		return undefined;
	}
	if (parsed.hostname !== "cdn.jsdelivr.net") return undefined;
	const match = parsed.pathname.match(/^\/npm\/((?:@[^/]+\/)?[^/@]+)@[^/]+\/(.+)$/u);
	if (!match?.[1] || !match[2]) return undefined;
	return { packageName: match[1], subpath: match[2] };
}

export function resolveLocalPluginModule(
	uri: string,
	resolveModule?: (specifier: string) => string,
): string | undefined {
	const parsed = parseJsDelivrNpmUrl(uri);
	if (!parsed) return undefined;
	const resolver = resolveModule ?? createRequire(import.meta.url).resolve;
	// The package root is resolved instead of `<package>/<subpath>`: the inlang plugins only
	// export ".", so a deep specifier is rejected even though the file is installed.
	try {
		const entry = resolver(parsed.packageName);
		return entry.replaceAll("\\", "/").endsWith(`/${parsed.subpath}`) ? entry : undefined;
	} catch {
		return undefined;
	}
}

/** Serve pinned inlang plugins from `node_modules` to any tool that fetches them by CDN URL. */
export function withLocalPlugins(fetchImpl: typeof fetch): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const localPath = resolveLocalPluginModule(url);
		if (localPath === undefined) return await fetchImpl(input, init);
		return new Response(await readFile(localPath, "utf8"), {
			headers: { "content-type": "text/javascript; charset=utf-8" },
		});
	}) as typeof fetch;
}

export function isValidPluginSource(text: string, contentType?: string | null): boolean {
	if (
		contentType &&
		/\b(?:text\/html|application\/xhtml\+xml|text\/xml|application\/xml)\b/iu.test(contentType)
	) {
		return false;
	}
	const trimmed = text.replace(/^\uFEFF/u, "").trimStart();
	if (trimmed.length === 0) return false;
	if (trimmed.startsWith("<")) return false;
	return true;
}

export async function readInlangSettings(projectDir: string): Promise<InlangSettings> {
	const raw = await readFile(join(projectDir, "settings.json"), "utf8");
	return JSON.parse(raw) as InlangSettings;
}

export async function countSourceMessageKeys(
	projectDir: string,
	settings: InlangSettings,
): Promise<number> {
	const rawPattern = settings["plugin.inlang.messageFormat"]?.pathPattern;
	const baseLocale = settings.baseLocale;
	if (!rawPattern || !baseLocale) return 0;
	const patterns = Array.isArray(rawPattern) ? rawPattern : [rawPattern];
	let count = 0;
	for (const pattern of patterns) {
		const messageFile = resolve(projectDir, "..", pattern.replaceAll("{locale}", baseLocale));
		if (!existsSync(messageFile)) continue;
		const parsed = JSON.parse(await readFile(messageFile, "utf8")) as Record<string, unknown>;
		count += Object.keys(parsed).filter((key) => !key.startsWith("$")).length;
	}
	return count;
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(tmpPath, content, "utf8");
	await rename(tmpPath, filePath);
}

/**
 * Resolve and validate an HTTP plugin module before `@inlang/sdk` runs.
 * Local `node_modules` resolution is preferred; invalid or failed CDN responses
 * throw without modifying any existing cache entry.
 */
export async function loadValidatedPluginModule(
	uri: string,
	projectDir: string,
	deps: PluginResolutionDeps = {},
): Promise<{ readonly source: string; readonly origin: "local" | "network" }> {
	const localPath = resolveLocalPluginModule(uri, deps.resolveModule);
	if (localPath !== undefined) {
		const source = await readFile(localPath, "utf8");
		if (!isValidPluginSource(source)) {
			throw new Error(`Local i18n plugin at ${localPath} is empty or invalid JS`);
		}
		return { origin: "local", source };
	}

	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	let response: Response;
	try {
		response = await fetchImpl(uri);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to fetch i18n plugin ${uri}: ${detail}`, { cause: error });
	}
	if (!response.ok) {
		throw new Error(
			`Failed to fetch i18n plugin ${uri}: HTTP ${response.status} ${response.statusText}`,
		);
	}
	const contentType = response.headers.get("content-type");
	const source = await response.text();
	if (!isValidPluginSource(source, contentType)) {
		throw new Error(
			`Invalid i18n plugin response from ${uri} (content-type: ${contentType ?? "unknown"})`,
		);
	}
	await writeFileAtomic(inlangPluginCachePath(projectDir, uri), source);
	return { origin: "network", source };
}

export async function assertCompiledCatalogNotEmpty(
	outdir: string,
	expectedMinMessages: number,
	label: string,
): Promise<void> {
	if (expectedMinMessages <= 0) return;
	const indexPath = join(outdir, "messages", "_index.js");
	const flatMessagesPath = join(outdir, "messages.js");
	const targetPath = existsSync(indexPath) ? indexPath : flatMessagesPath;
	if (!existsSync(targetPath)) {
		throw new Error(`i18n compile for ${label} produced no messages file at ${targetPath}`);
	}
	const content = await readFile(targetPath, "utf8");
	const exportMatches = content.match(/^\s*export\s+(?:\*|(?:\{|function|const))/gmu) ?? [];
	if (exportMatches.length === 0) {
		throw new Error(
			`i18n compile for ${label} emitted an empty catalog (expected ${expectedMinMessages} messages)`,
		);
	}
}

export async function replaceDirectorySafely(stagingDir: string, outdir: string): Promise<void> {
	const backupDir = `${outdir}.prev.${process.pid}.${Date.now()}`;
	const hadPrevious = existsSync(outdir);
	await mkdir(dirname(outdir), { recursive: true });
	if (hadPrevious) await rename(outdir, backupDir);
	try {
		await cp(stagingDir, outdir, { recursive: true });
		if (hadPrevious) await rm(backupDir, { force: true, recursive: true });
	} catch (error) {
		if (hadPrevious && !existsSync(outdir) && existsSync(backupDir)) {
			await rename(backupDir, outdir);
		}
		throw error;
	}
}

export async function compileTargetsSafely(
	targets: readonly CompileTarget[],
	options: {
		readonly compileFn: (opts: {
			emitGitIgnore: boolean;
			emitReadme: boolean;
			emitTsDeclarations: boolean;
			outdir: string;
			project: string;
			strategy: ("baseLocale" | "localStorage")[];
		}) => Promise<unknown>;
		readonly deps?: PluginResolutionDeps;
	},
): Promise<void> {
	const resolvedSources = new Map<string, string>();
	const targetMeta = new Map<
		CompileTarget,
		{ readonly minMessages: number; readonly settings: InlangSettings }
	>();

	for (const target of targets) {
		const settings = await readInlangSettings(target.project);
		const minMessages = await countSourceMessageKeys(target.project, settings);
		targetMeta.set(target, { minMessages, settings });
		for (const moduleUri of settings.modules ?? []) {
			if (!moduleUri.startsWith("http") || resolvedSources.has(moduleUri)) continue;
			const resolved = await loadValidatedPluginModule(moduleUri, target.project, options.deps);
			resolvedSources.set(moduleUri, resolved.source);
		}
	}

	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const cachedSource = resolvedSources.get(url);
		if (cachedSource !== undefined) {
			return new Response(cachedSource, {
				headers: { "content-type": "text/javascript; charset=utf-8" },
				status: 200,
			});
		}
		return await originalFetch(input, init);
	}) as typeof fetch;

	try {
		for (const target of targets) {
			const meta = targetMeta.get(target);
			const stagingDir = `${target.outdir}.staging.${process.pid}.${Date.now()}`;
			await rm(stagingDir, { force: true, recursive: true });
			try {
				await options.compileFn({
					emitGitIgnore: target.emitGitIgnore,
					emitReadme: false,
					emitTsDeclarations: true,
					outdir: stagingDir,
					project: target.project,
					strategy: target.strategy,
				});
				await assertCompiledCatalogNotEmpty(stagingDir, meta?.minMessages ?? 0, target.label);
				await replaceDirectorySafely(stagingDir, target.outdir);
			} finally {
				await rm(stagingDir, { force: true, recursive: true });
			}
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
}
