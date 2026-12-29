"use client";

import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { LogEntry } from "@/lib/api";
import { DARK_THEME, getHighlighter, LIGHT_THEME, tokenStyle } from "@/lib/highlighter";
import { cn } from "@tsukaima/ui/lib/utils";

interface LogToken {
	readonly content: string;
	readonly style: CSSProperties | undefined;
}

const entryTokenCache = new WeakMap<LogEntry, readonly LogToken[]>();

function toLogTokens(
	line: readonly { content: string; htmlStyle?: Record<string, string> }[],
): readonly LogToken[] {
	return line.map((token) => ({ content: token.content, style: tokenStyle(token.htmlStyle) }));
}

function useAnsiLogTokens(
	entries: readonly LogEntry[],
): readonly (readonly LogToken[] | undefined)[] {
	const [version, setVersion] = useState(0);

	useEffect(() => {
		const missing = entries.filter((entry) => !entryTokenCache.has(entry));
		if (missing.length === 0) return;
		let cancelled = false;
		void getHighlighter().then((highlighter) => {
			if (cancelled) return;
			const code = missing.map((entry) => entry.ansi).join("\n");
			const result = highlighter.codeToTokens(code, {
				defaultColor: "light",
				lang: "ansi",
				themes: {
					dark: DARK_THEME,
					light: LIGHT_THEME,
				},
			});
			for (const [index, entry] of missing.entries()) {
				const line = result.tokens[index] as
					| readonly { content: string; htmlStyle?: Record<string, string> }[]
					| undefined;
				if (line !== undefined) {
					entryTokenCache.set(entry, toLogTokens(line));
				}
			}
			setVersion((current) => current + 1);
		});
		return () => {
			cancelled = true;
		};
	}, [entries]);

	return useMemo(
		() => entries.map((entry) => entryTokenCache.get(entry)),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[entries, version],
	);
}

export interface LogTerminalProps {
	readonly className?: string;
	readonly emptyLabel: string;
	readonly entries: readonly LogEntry[];
	readonly follow: boolean;
}

export function LogTerminal({ className, emptyLabel, entries, follow }: LogTerminalProps) {
	const viewportRef = useRef<HTMLDivElement>(null);
	const tokens = useAnsiLogTokens(entries);

	useEffect(() => {
		if (!follow) return;
		const viewport = viewportRef.current;
		if (viewport === null) return;
		const frame = requestAnimationFrame(() => {
			viewport.scrollTop = viewport.scrollHeight;
		});
		return () => cancelAnimationFrame(frame);
	}, [entries.length, follow]);

	return (
		<div
			ref={viewportRef}
			role="log"
			aria-live={follow ? "polite" : "off"}
			className={cn(
				"max-h-[min(60vh,44rem)] min-h-64 overflow-auto rounded-xl border border-border",
				"bg-sidebar text-ink",
				className,
			)}
		>
			{entries.length === 0 ? (
				<p className="px-4 py-10 text-center font-mono text-xs text-muted-foreground">
					{emptyLabel}
				</p>
			) : (
				<pre className="m-0 min-w-max py-2 font-mono text-xs leading-5">
					<code>
						{entries.map((entry, lineIndex) => {
							const line = tokens?.[lineIndex];
							return (
								<span
									key={entry.id}
									data-level={entry.level}
									className="block min-h-5 whitespace-pre px-3 hover:bg-hover"
								>
									{line === undefined
										? entry.text
										: line.map((token, tokenIndex) => (
												<span
													key={`${tokenIndex}-${token.content}`}
													className="shiki-token"
													style={token.style}
												>
													{token.content}
												</span>
											))}
								</span>
							);
						})}
					</code>
				</pre>
			)}
		</div>
	);
}
