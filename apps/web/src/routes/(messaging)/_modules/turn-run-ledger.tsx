"use client";

import { useState, type ReactNode } from "react";
import { RunLedger, type LedgerStep } from "@tsukaima/ui/components/run-ledger";
import type { StatusKey } from "@tsukaima/ui/components/status";
import { TextLink } from "@tsukaima/ui/components/text-link";
import { cn } from "@tsukaima/ui/lib/utils";
import { type RunCardDefault, useRunCardDefault } from "@/lib/run-card-preference";
import { m } from "@/paraglide/messages";

export interface RunCardRow {
	readonly key: string;
	readonly node: ReactNode;
}

export type RunCardTone = "failed" | "interrupted";

/** Renders a turn's process rows using the shared v2 RunLedger component. */
export function TurnRunLedger({
	className,
	currentTool,
	elapsedSeconds,
	headline,
	mode,
	rows,
	stepCount,
	tone,
	working,
}: {
	readonly className?: string | undefined;
	readonly currentTool?: string | undefined;
	readonly elapsedSeconds?: number | undefined;
	readonly headline?: string | undefined;
	readonly mode?: RunCardDefault | undefined;
	readonly rows: readonly RunCardRow[];
	readonly stepCount: number;
	readonly tone?: RunCardTone | undefined;
	readonly working: boolean;
}) {
	const stored = useRunCardDefault();
	const effectiveMode = mode ?? stored;
	const [showAll, setShowAll] = useState(false);
	if (rows.length === 0 && !working) return null;

	const defaultOpen = effectiveMode !== "collapsed";
	const hidden =
		effectiveMode === "current" && !showAll ? Math.max(0, rows.length - 1) : 0;
	const visibleRows = hidden > 0 ? rows.slice(rows.length - 1) : rows;
	const summaryLabel =
		stepCount === 0
			? (headline ?? m.run_steps_summary())
			: working
				? m.run_card_step({ n: stepCount })
				: m.run_card_steps({ n: stepCount });
	const state: StatusKey = working
		? "run"
		: tone === "failed"
			? "bad"
			: tone === "interrupted"
				? "pause"
				: "ok";

	const steps: LedgerStep[] = [
		...(hidden > 0
			? [
					{
						id: "earlier-steps",
						state: "ok" as StatusKey,
						title: (
							<TextLink onClick={() => setShowAll(true)}>
								{m.run_card_earlier({ n: hidden })}
							</TextLink>
						),
					},
				]
			: []),
		...visibleRows.map((row, index) => ({
			id: row.key,
			state:
				working && index === visibleRows.length - 1
					? ("run" as StatusKey)
					: tone === "failed" && index === visibleRows.length - 1
						? ("bad" as StatusKey)
						: state === "pause" && index === visibleRows.length - 1
							? ("pause" as StatusKey)
							: ("ok" as StatusKey),
			title: row.node,
		})),
	];

	return (
		<RunLedger
			className={cn("w-full max-w-[46rem]", className)}
			label={summaryLabel}
			steps={steps}
			density="standard"
			collapsible={{
				defaultOpen,
				elapsed: elapsedSeconds === undefined ? undefined : `${elapsedSeconds}s`,
				summary:
					currentTool !== undefined && !defaultOpen ? (
						<span className="inline-flex min-w-0 items-center gap-2">
							<span className="shrink-0">{summaryLabel}</span>
							<span className="truncate font-mono text-xs text-muted-foreground">
								{currentTool}
							</span>
						</span>
					) : (
						summaryLabel
					),
			}}
		/>
	);
}
