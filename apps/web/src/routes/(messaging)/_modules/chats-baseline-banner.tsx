"use client";

import { Link } from "@tanstack/react-router";
import { AlertTriangle, Info } from "lucide-react";
import type { SessionBaseline } from "@tsukaima/contracts";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	Spinner,
	Tag,
	TextLink,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { MessageText } from "./message-text";

function methodLabel(baseline: SessionBaseline): string {
	switch (baseline.method) {
		case "llm":
			return m.baseline_method_llm();
		case "carry-forward":
			return m.baseline_method_carry_forward();
		case "fallback":
			return m.baseline_method_fallback();
		case "none":
			return m.baseline_method_none();
	}
}

export function ChatsBaselineBanner({
	baseline,
}: {
	readonly baseline: SessionBaseline | null | undefined;
}) {
	if (!baseline || baseline.status === "none") return null;

	const sourceTitle = baseline.sourceSessionTitle?.trim();
	const summary = baseline.summaryText?.trim() ?? "";
	const failed = baseline.status === "failed";
	const compacting = baseline.status === "compacting";
	const Icon = failed ? AlertTriangle : Info;

	// One row until asked for: the transcript below it is what the reader came for.
	return (
		<div className="mx-auto w-full max-w-transcript shrink-0 px-6 pt-2 max-md:px-4">
			<Disclosure
				className={cn("min-w-0 rounded-lg text-ink", failed ? "bg-warning-soft" : "bg-accent-soft")}
			>
				<DisclosureTrigger
					className="rounded-lg px-3 py-1.5"
					contentClassName="flex items-center gap-2"
				>
					{compacting ? (
						<Spinner size={14} label={m.baseline_compacting()} />
					) : (
						<Icon
							aria-hidden="true"
							className={cn("size-4 shrink-0", failed ? "text-warning" : "text-accent-ink")}
						/>
					)}
					<span className="min-w-0 wrap-anywhere">
						{failed
							? m.baseline_failed()
							: compacting
								? m.baseline_compacting()
								: m.baseline_title()}
					</span>
					{baseline.status === "ready" ? <Tag>{methodLabel(baseline)}</Tag> : null}
				</DisclosureTrigger>
				<DisclosurePanel className="space-y-2 px-3 pt-0 pb-3 text-sm text-ink-soft">
					{baseline.status === "ready" ? (
						<p className="flex flex-wrap items-center gap-x-2 gap-y-1">
							<span>{m.baseline_ready()}</span>
							<span className="text-xs text-muted-foreground tabular-nums">
								{m.baseline_chars({ chars: String(baseline.summaryChars) })}
							</span>
						</p>
					) : null}
					{baseline.sourceSessionId && sourceTitle ? (
						<TextLink
							render={
								<Link
									params={{ sessionId: baseline.sourceSessionId }}
									title={m.baseline_source_link()}
									to="/chat/$sessionId"
								/>
							}
							className="max-w-full"
						>
							<span className="min-w-0 truncate">{m.baseline_source({ title: sourceTitle })}</span>
						</TextLink>
					) : null}
					{summary.length > 0 ? (
						<div className="max-h-[40dvh] overflow-y-auto overscroll-contain rounded-md bg-sunk p-3">
							<MessageText markdown text={summary} />
						</div>
					) : null}
				</DisclosurePanel>
			</Disclosure>
		</div>
	);
}
