"use client";

import { type ReactNode, useEffect, useMemo, useState } from "react";
import { CodeBlock } from "@tsukaima/ui";
import { formatJson } from "@/lib/format-json";
import { DARK_THEME, getHighlighter, LIGHT_THEME, tokenStyle } from "@/lib/highlighter";

function useHighlightedJson(json: string | null): ReactNode {
	const [result, setResult] = useState<{ source: string; node: ReactNode } | null>(null);

	useEffect(() => {
		if (json === null) return;
		let cancelled = false;
		void getHighlighter()
			.then((highlighter) => {
				if (cancelled) return;
				const { tokens } = highlighter.codeToTokens(json, {
					defaultColor: "light",
					lang: "json",
					themes: { dark: DARK_THEME, light: LIGHT_THEME },
				});
				const node = tokens.map((line, lineIndex) => (
					<span key={lineIndex}>
						{lineIndex > 0 ? "\n" : null}
						{line.map((token) => (
							<span key={token.offset} className="shiki-token" style={tokenStyle(token.htmlStyle)}>
								{token.content}
							</span>
						))}
					</span>
				));
				setResult({ node, source: json });
			})
			// Highlighting is decoration: the formatted text stays on screen without it.
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [json]);

	return result !== null && result.source === json ? result.node : undefined;
}

/** Tool input or output: indented and highlighted when it is JSON, wrapped plain text otherwise. */
export function JsonCodeBlock({
	text,
	title,
	maxHeight = 240,
}: {
	readonly text: string;
	readonly title?: ReactNode;
	readonly maxHeight?: number | undefined;
}) {
	const json = useMemo(() => formatJson(text), [text]);
	const highlighted = useHighlightedJson(json);
	return (
		<CodeBlock
			code={json ?? text}
			highlighted={highlighted}
			maxHeight={maxHeight}
			{...(title === undefined ? {} : { title })}
			wrap
		/>
	);
}
