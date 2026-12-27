"use client";

import { Check, ChevronDown, Loader2, Pause, X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { type RunCardDefault, useRunCardDefault } from "@/lib/run-card-preference";
import { m } from "@/paraglide/messages";

export interface RunCardRow {
	readonly key: string;
	readonly node: ReactNode;
}

export type RunCardTone = "failed" | "interrupted";

/**
 * Which rows of a card are visible. The operator's own toggle wins over the stored default, and
 * "current" only trims the list until the operator asks for the earlier steps.
 */
export function resolveRunCardView(input: {
	readonly mode: RunCardDefault;
	readonly rowCount: number;
	readonly showAll: boolean;
	readonly userOpen: boolean | undefined;
}): { readonly hidden: number; readonly open: boolean } {
	const open = input.userOpen ?? input.mode !== "collapsed";
	const trimmed =
		open && input.userOpen === undefined && input.mode === "current" && !input.showAll;
	return { hidden: trimmed ? Math.max(0, input.rowCount - 1) : 0, open };
}

/** Mono status glyph shared by the card header and its step rows. */
export function RunCardGlyph({ tone, working }: { tone?: RunCardTone | undefined; working: boolean }) {
	if (working) {
		return <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin text-ink-soft" />;
	}
	if (tone === "failed") return <X aria-hidden="true" className="size-3 shrink-0 text-destructive" />;
	if (tone === "interrupted") return <Pause aria-hidden="true" className="size-3 shrink-0 text-warning" />;
	return <Check aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />;
}

/**
 * One bordered card for an agent run: a toggle header (step number, current tool while closed,
 * elapsed time) above one row per step. Only failures and interruptions are coloured.
 */
export function RunCard({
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
	/** Name of the running (or last) tool, shown in the header while the body is hidden. */
	readonly currentTool?: string | undefined;
	readonly elapsedSeconds?: number | undefined;
	/** Header text for a run that has no tool step yet. */
	readonly headline?: string | undefined;
	/** Overrides the stored default; the stored preference is used otherwise. */
	readonly mode?: RunCardDefault | undefined;
	readonly rows: readonly RunCardRow[];
	readonly stepCount: number;
	readonly tone?: RunCardTone | undefined;
	readonly working: boolean;
}) {
	const stored = useRunCardDefault();
	const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined);
	const [showAll, setShowAll] = useState(false);
	const bodyId = useId();
	const view = resolveRunCardView({
		mode: mode ?? stored,
		rowCount: rows.length,
		showAll,
		userOpen,
	});
	if (rows.length === 0 && !working) return null;
	const visible = view.hidden > 0 ? rows.slice(rows.length - 1) : rows;
	const label =
		stepCount === 0
			? (headline ?? m.run_steps_summary())
			: working
				? m.run_card_step({ n: stepCount })
				: m.run_card_steps({ n: stepCount });
	return (
		<div
			className={cn(
				"w-full max-w-[46rem] overflow-hidden rounded-lg border border-border bg-sidebar",
				className,
			)}
		>
			<button
				type="button"
				aria-controls={bodyId}
				aria-expanded={view.open}
				onClick={() => setUserOpen(!view.open)}
				className="flex min-h-11 w-full items-center gap-2.5 px-3 text-left text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
			>
				{working || tone !== undefined ? <RunCardGlyph tone={tone} working={working} /> : null}
				<span className={cn("shrink-0 font-mono", tone === "failed" ? "text-destructive" : "text-ink")}>
					{label}
				</span>
				{!view.open && currentTool !== undefined ? (
					<span className="min-w-0 truncate font-mono text-muted-foreground">{currentTool}</span>
				) : null}
				<span className="flex-1" />
				{elapsedSeconds === undefined ? null : (
					<span className="shrink-0 font-mono tabular-nums text-muted-foreground">
						{elapsedSeconds}s
					</span>
				)}
				<ChevronDown
					aria-hidden="true"
					className={cn(
						"size-3 shrink-0 text-muted-foreground transition-transform",
						view.open && "rotate-180",
					)}
				/>
			</button>
			{view.open && visible.length > 0 ? (
				<ol id={bodyId} className="flex flex-col gap-0.5 border-t border-border px-1.5 py-1.5">
					{view.hidden > 0 ? (
						<li>
							<button
								type="button"
								onClick={() => setShowAll(true)}
								className="w-full rounded px-1.5 py-1 text-left text-[12px] text-muted-foreground outline-none hover:bg-line2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
							>
								{m.run_card_earlier({ n: view.hidden })}
							</button>
						</li>
					) : null}
					{visible.map((row) => (
						<li key={row.key} className="min-w-0">
							{row.node}
						</li>
					))}
				</ol>
			) : null}
		</div>
	);
}
