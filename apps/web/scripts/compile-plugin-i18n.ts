import { compile } from "@inlang/paraglide-js";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const pluginsDir = join(root, "plugins");
const entries = await readdir(pluginsDir, { withFileTypes: true });

const targets: { readonly dir: string; readonly name: string }[] = [];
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
	targets.push({ dir, name: entry.name });
}

await Promise.all(
	targets.map(async ({ dir, name }) => {
		const project = join(dir, "project.inlang");
		try {
			await compile({
				emitGitIgnore: false,
				emitReadme: false,
				emitTsDeclarations: true,
				outdir: join(dir, "src/paraglide"),
				project,
				strategy: ["baseLocale"],
			});
			console.log(`compiled plugin i18n: ${name}`);
		} catch (error) {
			console.error(`failed to compile plugin i18n: ${name}`, error);
			process.exitCode = 1;
		}
	}),
);
