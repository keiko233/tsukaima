import type { HighlighterCore, LanguageInput, ThemeInput } from "shiki/core";

const WORKSPACE_LANG_ALIASES: Readonly<Record<string, string>> = {
	bash: "bash",
	cjs: "javascript",
	css: "css",
	diff: "diff",
	htm: "html",
	html: "html",
	js: "javascript",
	javascript: "javascript",
	json: "json",
	jsonc: "json",
	jsx: "tsx",
	md: "markdown",
	markdown: "markdown",
	mjs: "javascript",
	py: "python",
	python: "python",
	rs: "rust",
	rust: "rust",
	sh: "bash",
	sql: "sql",
	toml: "toml",
	ts: "typescript",
	tsx: "tsx",
	typescript: "typescript",
	yml: "yaml",
	yaml: "yaml",
	zsh: "bash",
};

const WORKSPACE_LANG_LOADERS: Readonly<Record<string, () => Promise<{ default: unknown }>>> = {
	bash: () => import("shiki/langs/bash.mjs"),
	css: () => import("shiki/langs/css.mjs"),
	diff: () => import("shiki/langs/diff.mjs"),
	html: () => import("shiki/langs/html.mjs"),
	javascript: () => import("shiki/langs/javascript.mjs"),
	json: () => import("shiki/langs/json.mjs"),
	markdown: () => import("shiki/langs/markdown.mjs"),
	python: () => import("shiki/langs/python.mjs"),
	rust: () => import("shiki/langs/rust.mjs"),
	sql: () => import("shiki/langs/sql.mjs"),
	toml: () => import("shiki/langs/toml.mjs"),
	tsx: () => import("shiki/langs/tsx.mjs"),
	typescript: () => import("shiki/langs/typescript.mjs"),
	yaml: () => import("shiki/langs/yaml.mjs"),
};

let corePromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();

function escapeHtml(text: string): string {
	return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

async function getWorkspaceHighlighter(): Promise<HighlighterCore> {
	if (corePromise === null) {
		corePromise = (async () => {
			const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] =
				await Promise.all([
					import("shiki/core"),
					import("shiki/engine/javascript"),
					import("shiki/themes/github-light.mjs"),
					import("shiki/themes/github-dark.mjs"),
				]);
			return createHighlighterCore({
				engine: createJavaScriptRegexEngine(),
				langs: [] as LanguageInput[],
				themes: [light.default as ThemeInput, dark.default as ThemeInput],
			});
		})();
	}
	return corePromise;
}

export async function renderWorkspaceCodeHtml(code: string, rawLanguage: string): Promise<string> {
	const canonical = WORKSPACE_LANG_ALIASES[rawLanguage.toLowerCase()];
	const loader = canonical === undefined ? undefined : WORKSPACE_LANG_LOADERS[canonical];
	if (canonical === undefined || loader === undefined) {
		return `<pre class="shiki"><code>${escapeHtml(code)}</code></pre>`;
	}
	const highlighter = await getWorkspaceHighlighter();
	if (!loadedLangs.has(canonical)) {
		const grammar = await loader();
		await highlighter.loadLanguage(grammar.default as LanguageInput);
		loadedLangs.add(canonical);
	}
	return highlighter.codeToHtml(code, {
		lang: canonical,
		themes: { dark: "github-dark", light: "github-light" },
	});
}
