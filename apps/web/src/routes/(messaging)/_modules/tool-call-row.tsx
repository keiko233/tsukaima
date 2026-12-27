"use client";

import type { ToolCallState } from "@tanstack/ai";
import { Check, ChevronDown, Circle, Loader2, Pause, X } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Disclosure, DisclosurePanel } from "@tsukaima/ui/components/disclosure";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { ExpandableText, isLongText } from "./expandable-text";

export type ToolCallStatus = ToolCallState | "done" | "running" | "pending" | "interrupted";

export interface ToolCallRowProps {
	/** Compact single-line JSON of the call arguments, shown truncated in the header. */
	readonly argumentsText?: string;
	/** Extra header badge, e.g. the live "working" label. */
	readonly badge?: ReactNode;
	/** Mono duration shown at the row end, e.g. `0.8s`. */
	readonly durationLabel?: string;
	readonly isError?: boolean;
	readonly output?: string;
	/** Lifecycle of the call; drives the leading status icon. */
	readonly state?: ToolCallStatus;
	readonly toolName: string;
}

/** Keys worth surfacing in a compact header; the rest collapse into a JSON summary. */
const SUMMARY_KEYS = [
	"path",
	"file_path",
	"query",
	"command",
	"url",
	"pattern",
	"sessionId",
	"name",
] as const;

function formatArguments(text: string): { code: string; language: "json" | "text" } {
	try {
		return { code: JSON.stringify(JSON.parse(text), null, 2), language: "json" };
	} catch {
		return { code: text, language: "text" };
	}
}

function compactValue(value: unknown): string | undefined {
	if (typeof value === "string") {
		const single = value.replace(/\s+/gu, " ").trim();
		return single.length === 0 ? undefined : single;
	}
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return undefined;
}

/**
 * One readable line for the collapsed row: the most telling argument when the call names a
 * path/query/command, otherwise a compact JSON fallback.
 */
export function toolCallSummary(argumentsText: string | undefined): string {
	const text = (argumentsText ?? "").trim();
	if (text.length === 0) return "";
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			const record = parsed as Record<string, unknown>;
			for (const key of SUMMARY_KEYS) {
				const value = compactValue(record[key]);
				if (value !== undefined) return value;
			}
			return JSON.stringify(parsed);
		}
		return JSON.stringify(parsed);
	} catch {
		return text;
	}
}

function statusOf({
	state,
	isError,
}: {
	state: ToolCallStatus | undefined;
	isError: boolean | undefined;
}): "working" | "done" | "error" | "idle" | "interrupted" {
	if (isError === true || state === "error") return "error";
	if (state === "interrupted") return "interrupted";
	if (state === "complete" || state === "done") return "done";
	if (
		state === "pending" ||
		state === "running" ||
		state === "awaiting-input" ||
		state === "input-streaming" ||
		state === "input-complete" ||
		state === "approval-requested" ||
		state === "approval-responded"
	) {
		return "working";
	}
	return "idle";
}

function StatusIcon({ status }: { status: ReturnType<typeof statusOf> }) {
	switch (status) {
		case "working":
			return <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin text-ink-soft" />;
		case "done":
			return <Check aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />;
		case "error":
			return <X aria-hidden="true" className="size-3 shrink-0 text-destructive" />;
		case "interrupted":
			return <Pause aria-hidden="true" className="size-3 shrink-0 text-warning" />;
		case "idle":
			return (
				<Circle
					aria-hidden="true"
					className="size-3 shrink-0 text-muted-foreground"
					strokeDasharray="3 3"
				/>
			);
	}
}

/**
 * One tool call as a timeline-style compact row: status, monospace name, and the most relevant
 * argument inline. Expanding shows the full input and output in normal document flow — never an
 * inner scroll box.
 */
export function ToolCallRow({
	argumentsText,
	badge,
	durationLabel,
	isError,
	output,
	state,
	toolName,
}: ToolCallRowProps) {
	const [open, setOpen] = useState(false);
	const contentId = useId();
	const args = argumentsText ?? "";
	const result = output ?? "";
	const status = statusOf({ isError, state });
	const completed = status === "done" || status === "error";
	const summary = toolCallSummary(args);
	const expandable = args.length > 0 || result.length > 0 || completed;
	const formattedArgs = useMemo(() => formatArguments(args), [args]);
	const longOutput = isLongText(result);

	const header = (
		<>
			<StatusIcon status={status} />
			<span
				className={cn(
					"shrink-0 font-mono",
					status === "error" ? "text-destructive" : status === "idle" ? "text-muted-foreground" : "text-ink-soft",
				)}
			>
				{toolName}
			</span>
			{summary.length > 0 ? (
				<span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
			) : null}
			{badge}
			{durationLabel === undefined ? null : (
				<span className="ms-auto shrink-0 font-mono tabular-nums text-muted-foreground">{durationLabel}</span>
			)}
			{expandable ? (
				<ChevronDown
					aria-hidden="true"
					className={cn(
						"size-3 shrink-0 text-muted-foreground transition-transform",
						durationLabel === undefined && "ms-auto",
						open && "rotate-180",
					)}
				/>
			) : null}
		</>
	);
	const headerClass = cn(
		"inline-flex min-h-6 w-full min-w-0 max-w-full items-center gap-2 rounded-sm px-1.5 text-left text-xs leading-5",
		"text-muted-foreground",
	);

	return (
		<div className="flex w-full min-w-0 flex-col items-start">
			{expandable ? (
				<button
					type="button"
					aria-expanded={open}
					aria-controls={contentId}
					onClick={() => setOpen((value) => !value)}
					className={cn(
						headerClass,
						"outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
						"hover:bg-line2",
					)}
				>
					{header}
				</button>
			) : (
				<span className={headerClass}>{header}</span>
			)}
			{expandable ? (
				<Disclosure open={open} className="w-full">
					<DisclosurePanel id={contentId} keepMounted className="py-0 ps-0">
					<div className="mt-0.5 flex w-full flex-col gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-left text-xs leading-5">
						{args.length > 0 ? (
							<section className="flex min-w-0 flex-col gap-0.5">
								<span className="text-xs text-muted-foreground">
									{m.tool_call_input()}
								</span>
								<pre className="max-w-full whitespace-pre-wrap break-words font-mono text-xs leading-5 text-ink">
									{formattedArgs.code}
								</pre>
							</section>
						) : null}
						{completed ? (
							<section className="flex min-w-0 flex-col gap-0.5">
								<span className="text-xs text-muted-foreground">
									{m.tool_call_output()}
								</span>
								{result.length > 0 ? (
									<ExpandableText
										as="pre"
										className={cn(
											"font-mono text-xs leading-5",
											status === "error" ? "text-destructive" : "text-muted-foreground",
										)}
										text={result}
									/>
								) : (
									<span className="text-xs text-muted-foreground italic">
										{m.tool_call_no_output()}
									</span>
								)}
							</section>
						) : null}
						{!completed && result.length > 0 ? (
							<section className="flex min-w-0 flex-col gap-0.5">
								<span className="text-xs text-muted-foreground">
									{m.tool_call_output()}
								</span>
								<ExpandableText
									as="pre"
									className={cn(
										"font-mono text-xs leading-5",
										longOutput ? "" : "text-muted-foreground",
									)}
									text={result}
								/>
							</section>
						) : null}
					</div>
					</DisclosurePanel>
				</Disclosure>
			) : null}
		</div>
	);
}
