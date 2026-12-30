"use client";

import {
	Collapsible,
	CollapsiblePanel,
	CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import { ChevronRight } from "lucide-react";
import { useState, type HTMLAttributes, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { TOUCH_HIT_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";
import { StatusIcon, type StatusKey } from "./status.tsx";
import { TextLink } from "./text-link.tsx";

export const runLedgerMessages = {
	stop: "Stop",
};

export type RunLedgerMessages = typeof runLedgerMessages;

export type LedgerDensity = "brief" | "standard" | "detailed";
export type LedgerOutputKind = "diff" | "failure" | "raw";

export interface LedgerStep {
	id: string;
	state: StatusKey;
	title: ReactNode;
	meta?: ReactNode;
	detail?: ReactNode;
	output?: ReactNode;
	outputKind?: LedgerOutputKind;
}

export interface RunLedgerCollapsible {
	summary: ReactNode;
	/** Explicit bar state; when omitted, derived from steps. */
	state?: StatusKey;
	elapsed?: ReactNode;
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onStop?: () => void;
}

export interface RunLedgerProps extends HTMLAttributes<HTMLDivElement> {
	steps: readonly LedgerStep[];
	density?: LedgerDensity;
	collapsible?: RunLedgerCollapsible;
	label: string;
	labels?: Partial<RunLedgerMessages>;
}

function resolveLedgerState(steps: readonly LedgerStep[]): StatusKey {
	if (steps.some((step) => step.state === "run")) return "run";
	if (steps.some((step) => step.state === "bad")) return "bad";
	if (steps.some((step) => step.state === "wait")) return "wait";
	if (steps.some((step) => step.state === "unknown")) return "unknown";
	if (steps.some((step) => step.state === "pause")) return "pause";
	if (steps.some((step) => step.state === "off")) return "off";
	if (steps.some((step) => step.state === "queue")) return "queue";
	return "ok";
}

function LedgerList({
	steps,
	density,
	label,
}: {
	steps: readonly LedgerStep[];
	density: LedgerDensity;
	label: string;
}) {
	const currentRunning = steps.toReversed().find((step) => step.state === "run");
	const announcement =
		currentRunning === undefined
			? null
			: typeof currentRunning.title === "string" || typeof currentRunning.title === "number"
				? currentRunning.title
				: null;
	return (
		<div className="min-w-0">
			<ol aria-label={label} className="flex flex-col">
				{steps.map((step, index) => {
					const isLast = index === steps.length - 1;
					const isFailed = step.state === "bad";
					const showDetail =
						step.detail != null && (density !== "brief" || isFailed);
					const outputKind = step.outputKind ?? "raw";
					const showOutput =
						step.output != null &&
						(density === "detailed" ||
							(density === "standard" &&
								(outputKind === "diff" || outputKind === "failure")));

					return (
						<li key={step.id} className={cn("flex gap-2.5", !isLast && "pb-3.5")}>
							<div className="flex w-5 shrink-0 flex-col items-center">
								<StatusIcon state={step.state} size={16} className="mt-0.5" />
								{!isLast ? (
									<span
										aria-hidden="true"
										className="mt-1.5 min-h-2 w-px flex-1 bg-line2"
									/>
								) : null}
							</div>
							<div className="flex min-w-0 flex-1 flex-col">
								<div className="flex items-baseline justify-between gap-3">
									<span className="min-w-0 flex-1 wrap-anywhere text-sm text-ink">{step.title}</span>
									{step.meta != null ? (
										<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
											{step.meta}
										</span>
									) : null}
								</div>
								{showDetail ? (
									<div
										className={cn(
											"mt-2 text-xs wrap-anywhere",
											isFailed ? "text-destructive" : "text-muted-foreground",
										)}
									>
										{step.detail}
									</div>
								) : null}
								{showOutput ? <div className="mt-2 min-w-0">{step.output}</div> : null}
							</div>
						</li>
					);
				})}
			</ol>
			<div aria-live="polite" className="sr-only">
				{announcement}
			</div>
		</div>
	);
}

export function RunLedger({
	steps,
	density = "standard",
	collapsible,
	label,
	labels,
	className,
	...rest
}: RunLedgerProps) {
	const t = useMessages("runLedger", runLedgerMessages, labels);
	const [internalOpen, setInternalOpen] = useState(collapsible?.defaultOpen ?? false);

	if (!collapsible) {
		return (
			<div {...rest} className={cn("min-w-0", className)}>
				<LedgerList steps={steps} density={density} label={label} />
			</div>
		);
	}

	const isControlled = collapsible.open !== undefined;
	const open = isControlled ? collapsible.open : internalOpen;
	const state = collapsible.state ?? resolveLedgerState(steps);
	const isRunning = state === "run";

	const handleOpenChange = (next: boolean) => {
		if (!isControlled) setInternalOpen(next);
		collapsible.onOpenChange?.(next);
	};

	return (
		<Collapsible
			open={open}
			onOpenChange={handleOpenChange}
			{...rest}
			className={cn("flex min-w-0 flex-col gap-2", className)}
		>
			<div
				className={cn(
					"flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-sm max-md:h-9 max-md:rounded-lg max-md:px-3",
					isRunning ? "bg-accent-soft text-accent-ink" : "bg-sunk text-ink-soft",
				)}
			>
				<CollapsibleTrigger
					className={cn(
						"group relative flex h-full min-w-0 flex-1 items-center gap-2 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
						TOUCH_HIT_CLASS,
					)}
				>
					<StatusIcon state={state} size={14} aria-hidden />
					<span className="min-w-0 flex-1 truncate">{collapsible.summary}</span>
					{collapsible.elapsed != null ? (
						<span className="shrink-0 text-xs tabular-nums opacity-85">
							{collapsible.elapsed}
						</span>
					) : null}
					<ChevronRight
						aria-hidden="true"
						className="size-3.5 shrink-0 transition-transform duration-120 group-data-open:rotate-90"
					/>
				</CollapsibleTrigger>
				{isRunning && collapsible.onStop ? (
					<TextLink onClick={collapsible.onStop} className="shrink-0">
						{t("stop")}
					</TextLink>
				) : null}
			</div>
			<CollapsiblePanel className="min-w-0 pt-1 ps-1">
				<LedgerList steps={steps} density={density} label={label} />
			</CollapsiblePanel>
		</Collapsible>
	);
}
