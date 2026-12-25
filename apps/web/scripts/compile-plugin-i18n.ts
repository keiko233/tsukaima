import { compile } from "@inlang/paraglide-js";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const pluginsDir = join(root, "plugins");
const entries = await readdir(pluginsDir, { withFileTypes: true });

interface CompileTarget {
	readonly emitGitIgnore: boolean;
	readonly label: string;
	readonly outdir: string;
	readonly project: string;
	readonly strategy: ("baseLocale" | "localStorage")[];
}

const targets: CompileTarget[] = [
	{
		emitGitIgnore: true,
		label: "web",
		outdir: join(root, "apps/web/src/paraglide"),
		project: join(root, "apps/web/project.inlang"),
		strategy: ["localStorage", "baseLocale"],
	},
];

for (const entry of entries) {
	if (!entry.isDirectory()) continue;
	const dir = join(pluginsDir, entry.name);
	if (!existsSync(join(dir, "tsukaima.plugin.json"))) {
		if (existsSync(join(dir, "package.json"))) {
			console.error(
				`plugin ${entry.name} has package.json but no tsukaima.plugin.json; rename legacy manifests`,
			);
			process.exitCode = 1;
		}
		continue;
	}
	targets.push({
		emitGitIgnore: false,
		label: entry.name,
		outdir: join(dir, "src/paraglide"),
		project: join(dir, "project.inlang"),
		strategy: ["baseLocale"],
	});
}

await Promise.all(
	targets.map(async (target) => {
		try {
			await compile({
				emitGitIgnore: target.emitGitIgnore,
				emitReadme: false,
				emitTsDeclarations: true,
				outdir: target.outdir,
				project: target.project,
				strategy: target.strategy,
			});
			console.log(`compiled i18n: ${target.label}`);
		} catch (error) {
			console.error(`failed to compile i18n: ${target.label}`, error);
			process.exitCode = 1;
		}
	}),
);
