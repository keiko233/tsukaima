"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";

export const codeBlockMessages = {
	copy: "Copy code",
	copied: "Copied",
};

export type CodeBlockMessages = typeof codeBlockMessages;

export interface CodeBlockProps extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "title"> {
	code: string;
	label?: string;
	copyable?: boolean;
	wrap?: boolean;
	maxHeight?: number;
	/** Heading row above the code. The copy button moves into it, so the code keeps full width. */
	title?: ReactNode;
	/** Highlighted rendering of `code`. `code` stays the clipboard text. */
	highlighted?: ReactNode;
	labels?: Partial<CodeBlockMessages>;
}

export function CodeBlock({
	code,
	label,
	copyable = true,
	wrap = false,
	maxHeight = 288,
	title,
	highlighted,
	labels,
	className,
	...rest
}: CodeBlockProps) {
	const t = useMessages("codeBlock", codeBlockMessages, labels);
	const [copied, setCopied] = useState(false);
	const [scrollable, setScrollable] = useState(false);
	const preRef = useRef<HTMLPreElement>(null);

	useEffect(() => {
		const el = preRef.current;
		if (!el) return;
		setScrollable(el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth);
	}, [code, maxHeight]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1600);
		return () => clearTimeout(timer);
	}, [copied]);

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
		} catch {
			setCopied(false);
		}
	};

	const copyButton = copyable ? (
		<IconButton
			size="sm"
			label={copied ? t("copied") : t("copy")}
			icon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
			onClick={() => void handleCopy()}
		/>
	) : null;

	return (
		<div
			{...rest}
			className={cn(
				"flex min-w-0",
				title != null ? "flex-col" : "items-start",
				"overflow-hidden rounded-md bg-sunk",
				className,
			)}
		>
			{title != null ? (
				<div className="flex min-h-8 items-center justify-between gap-2 ps-3 pe-1">
					<span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
						{title}
					</span>
					{copyButton}
				</div>
			) : null}
			<pre
				ref={preRef}
				aria-label={label}
				tabIndex={scrollable ? 0 : undefined}
				style={{ maxHeight }}
				className={cn(
					"min-w-0 flex-1 overflow-auto p-3 font-mono text-xs text-ink-soft",
					title != null && "pt-0",
					wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
					"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
				)}
			>
				<code>{highlighted ?? code}</code>
			</pre>
			{title == null && copyButton !== null ? (
				<div className="shrink-0 p-1.5 ps-0">{copyButton}</div>
			) : null}
		</div>
	);
}
