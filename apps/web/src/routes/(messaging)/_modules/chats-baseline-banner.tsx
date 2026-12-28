"use client";

import { Link } from "@tanstack/react-router";
import type { SessionBaseline } from "@tsukaima/contracts";
import {
	Banner,
	CodeBlock,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	Spinner,
	Tag,
	TextLink,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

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

	return (
		<div className="mx-auto w-full max-w-transcript shrink-0 px-6 pt-3 max-md:px-4">
			<Banner
				variant="block"
				tone={baseline.status === "failed" ? "warning" : "info"}
				title={
					<span className="inline-flex flex-wrap items-center gap-2">
						{baseline.status === "compacting" ? (
							<Spinner size={14} label={m.baseline_compacting()} />
						) : null}
						<span>{m.baseline_title()}</span>
						{baseline.status === "ready" ? <Tag>{methodLabel(baseline)}</Tag> : null}
						{baseline.status === "ready" ? (
							<span className="text-xs font-normal text-muted-foreground tabular-nums">
								{m.baseline_chars({ chars: String(baseline.summaryChars) })}
							</span>
						) : null}
					</span>
				}
				action={
					baseline.sourceSessionId && sourceTitle ? (
						<TextLink
							render={
								<Link
									params={{ sessionId: baseline.sourceSessionId }}
									title={m.baseline_source_link()}
									to="/chat/$sessionId"
								/>
							}
						>
							<span className="max-w-48 truncate">{m.baseline_source({ title: sourceTitle })}</span>
						</TextLink>
					) : undefined
				}
			>
				<div className="space-y-2">
					<p>
						{baseline.status === "compacting"
							? m.baseline_compacting()
							: baseline.status === "failed"
								? m.baseline_failed()
								: m.baseline_ready()}
					</p>
					{summary.length > 0 ? (
						<Disclosure>
							<DisclosureTrigger className="h-auto p-0 text-xs font-medium text-accent-ink hover:underline">
								{m.baseline_summary_toggle()}
							</DisclosureTrigger>
							<DisclosurePanel className="pt-2">
								<CodeBlock code={summary} maxHeight={200} />
							</DisclosurePanel>
						</Disclosure>
					) : null}
				</div>
			</Banner>
		</div>
	);
}
