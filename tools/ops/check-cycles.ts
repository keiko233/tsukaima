#!/usr/bin/env bun
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const IGNORED_DIRS = new Set([
	".git",
	".turbo",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"target",
]);
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?["']([^"']+)["']/gu;

function isTestFile(relPath: string): boolean {
	return (
		relPath.includes("/tests/") ||
		relPath.endsWith(".test.ts") ||
		relPath.endsWith(".test.tsx") ||
		relPath.endsWith(".spec.ts") ||
		relPath.endsWith(".spec.tsx")
	);
}

function collectSourceFiles(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!IGNORED_DIRS.has(entry.name)) {
				collectSourceFiles(join(dir, entry.name), out);
			}
			continue;
		}
		if (!entry.isFile()) continue;
		const ext = extname(entry.name);
		if (ext !== ".ts" && ext !== ".tsx") continue;
		const full = join(dir, entry.name);
		const rel = relative(ROOT, full).replaceAll("\\", "/");
		if (!isTestFile(rel)) {
			out.push(rel);
		}
	}
}

function isExistingFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function resolveImport(fromRel: string, specifier: string): string | undefined {
	let basePath: string | undefined;
	if (specifier.startsWith(".")) {
		basePath = resolve(ROOT, dirname(fromRel), specifier);
	} else if (fromRel.startsWith("apps/web/src/") && specifier.startsWith("@/")) {
		basePath = resolve(ROOT, "apps/web/src", specifier.slice(2));
	} else {
		return undefined;
	}

	const candidates = [basePath];
	if (basePath.endsWith(".js")) {
		candidates.push(`${basePath.slice(0, -3)}.ts`, `${basePath.slice(0, -3)}.tsx`);
	}
	candidates.push(
		`${basePath}.ts`,
		`${basePath}.tsx`,
		join(basePath, "index.ts"),
		join(basePath, "index.tsx"),
	);

	for (const candidate of candidates) {
		if (isExistingFile(candidate)) {
			const rel = relative(ROOT, candidate).replaceAll("\\", "/");
			if (!rel.startsWith("..") && !isTestFile(rel)) {
				return rel;
			}
		}
	}
	return undefined;
}

function findCycles(files: readonly string[]): string[][] {
	const adj = new Map<string, Set<string>>();
	for (const file of files) {
		const edges = new Set<string>();
		const content = readFileSync(join(ROOT, file), "utf8");
		IMPORT_RE.lastIndex = 0;
		for (const match of content.matchAll(IMPORT_RE)) {
			const spec = match[1];
			if (spec === undefined) continue;
			const target = resolveImport(file, spec);
			if (target !== undefined && target !== file) {
				edges.add(target);
			}
		}
		adj.set(file, edges);
	}

	let nextIndex = 0;
	const indices = new Map<string, number>();
	const lowlinks = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const cycles: string[][] = [];

	function strongConnect(v: string): void {
		indices.set(v, nextIndex);
		lowlinks.set(v, nextIndex);
		nextIndex += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of adj.get(v) ?? []) {
			if (!indices.has(w)) {
				strongConnect(w);
				lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
			} else if (onStack.has(w)) {
				lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
			}
		}

		if (lowlinks.get(v) === indices.get(v)) {
			const scc: string[] = [];
			while (true) {
				const w = stack.pop()!;
				onStack.delete(w);
				scc.push(w);
				if (w === v) break;
			}
			if (scc.length > 1) {
				cycles.push(scc.toSorted());
			}
		}
	}

	for (const file of files) {
		if (!indices.has(file)) {
			strongConnect(file);
		}
	}
	return cycles.toSorted((a, b) => a[0]!.localeCompare(b[0]!));
}

const files: string[] = [];
collectSourceFiles(ROOT, files);
const cycles = findCycles(files);

if (cycles.length === 0) {
	console.log(`check-cycles: OK (0 import cycles across ${files.length} source files)`);
	process.exit(0);
}

console.error(`check-cycles: FOUND ${cycles.length} import cycle(s):`);
for (const cycle of cycles) {
	console.error(`  - ${cycle.join(" <-> ")}`);
}
process.exit(1);
