import type { CSSProperties } from "react";
import type { HighlighterCore, ThemeInput } from "shiki/core";

export const LIGHT_THEME = "github-light-high-contrast";
export const DARK_THEME = "github-dark-high-contrast";

let highlighterPromise: Promise<HighlighterCore> | null = null;

/** One lazily loaded Shiki instance for the app; `ansi` is built in, `json` ships with it. */
export function getHighlighter(): Promise<HighlighterCore> {
	highlighterPromise ??= (async () => {
		const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark, json] =
			await Promise.all([
				import("shiki/core"),
				import("shiki/engine/javascript"),
				import("shiki/themes/github-light-high-contrast.mjs"),
				import("shiki/themes/github-dark-high-contrast.mjs"),
				import("shiki/langs/json.mjs"),
			]);
		return createHighlighterCore({
			engine: createJavaScriptRegexEngine(),
			langs: [json.default],
			themes: [light.default as ThemeInput, dark.default as ThemeInput],
		});
	})().catch((error: unknown) => {
		// A failed chunk load (offline, redeploy) must not poison every later call.
		highlighterPromise = null;
		throw error;
	});
	return highlighterPromise;
}

/** Style for a `.shiki-token` span rendered from a light/dark `codeToTokens` result. */
export function tokenStyle(
	htmlStyle: Record<string, string> | undefined,
): CSSProperties | undefined {
	if (htmlStyle === undefined) return undefined;
	return { ...htmlStyle, "--shiki-token-light": htmlStyle.color } as CSSProperties;
}
