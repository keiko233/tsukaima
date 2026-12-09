import { useState } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";

/** Show long output in full once it crosses either of these limits. */
const LONG_LINE_COUNT = 20;
const LONG_CHAR_COUNT = 1_600;

export function isLongText(text: string): boolean {
	if (text.length > LONG_CHAR_COUNT) return true;
	let lines = 0;
	for (const char of text) {
		if (char === "\n") lines += 1;
		if (lines >= LONG_LINE_COUNT) return true;
	}
	return false;
}

export function lineCount(text: string): number {
	if (text.length === 0) return 0;
	let lines = 1;
	for (const char of text) if (char === "\n") lines += 1;
	return lines;
}

/**
 * Long model or tool text shown inline in the document flow. There is deliberately no inner
 * scroll container: the transcript is the only scroller, and expanding here grows the page.
 */
export function ExpandableText({
	text,
	className,
	toggleClassName,
	as = "p",
}: {
	text: string;
	className?: string;
	toggleClassName?: string;
	as?: "p" | "pre" | "div";
}) {
	const [open, setOpen] = useState(false);
	const long = isLongText(text);
	const shown = long && !open ? text.slice(0, LONG_CHAR_COUNT) : text;
	const Tag = as;
	return (
		<div className="flex w-full min-w-0 flex-col items-start">
			<Tag className={cn("max-w-full whitespace-pre-wrap break-words", className)}>{shown}</Tag>
			{long ? (
				<button
					type="button"
					onClick={() => setOpen((value) => !value)}
					className={cn(
						"mt-1 rounded text-[10px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
						toggleClassName,
					)}
				>
					{open ? m.tool_call_show_less() : m.tool_call_show_all({ lines: lineCount(text) })}
				</button>
			) : null}
		</div>
	);
}
