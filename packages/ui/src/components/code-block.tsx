"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState, type HTMLAttributes } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";

export const codeBlockMessages = {
	copy: "Copy code",
	copied: "Copied",
};

export type CodeBlockMessages = typeof codeBlockMessages;

export interface CodeBlockProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
	code: string;
	label?: string;
	copyable?: boolean;
	wrap?: boolean;
	maxHeight?: number;
	labels?: Partial<CodeBlockMessages>;
}

export function CodeBlock({
	code,
	label,
	copyable = true,
	wrap = false,
	maxHeight = 288,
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

	return (
		<div
			{...rest}
			className={cn("flex min-w-0 items-start overflow-hidden rounded-md bg-sunk", className)}
		>
			<pre
				ref={preRef}
				aria-label={label}
				tabIndex={scrollable ? 0 : undefined}
				style={{ maxHeight }}
				className={cn(
					"min-w-0 flex-1 overflow-auto p-3 font-mono text-xs text-ink-soft",
					wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
					"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
				)}
			>
				<code>{code}</code>
			</pre>
			{copyable ? (
				<div className="shrink-0 p-1.5 ps-0">
					<IconButton
						size="sm"
						label={copied ? t("copied") : t("copy")}
						icon={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
						onClick={() => void handleCopy()}
					/>
				</div>
			) : null}
		</div>
	);
}
