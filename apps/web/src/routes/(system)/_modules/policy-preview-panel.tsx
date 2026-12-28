"use client";

import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ConversationPolicy, PolicyOverriddenConversation } from "@tsukaima/contracts";
import { KeyValue, ListRow, Tag } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { computeBurstPreview, formatSecShort } from "./policy-defaults-helpers";

export interface PolicyPreviewPanelProps {
	readonly draft: ConversationPolicy;
	readonly saved: ConversationPolicy;
	readonly overridden: readonly PolicyOverriddenConversation[];
	readonly dirty: boolean;
}

export function PolicyPreviewPanel({
	draft,
	saved,
	overridden,
	dirty,
}: PolicyPreviewPanelProps) {
	const preview = computeBurstPreview(draft);
	const savedPreview = computeBurstPreview(saved);
	const deltaSec = Math.round((preview.replyStartSec - savedPreview.replyStartSec) * 10) / 10;
	const pct = (sec: number) => `${Math.min(100, Math.max(0, (sec / preview.axisMaxSec) * 100))}%`;
	const quietWidthPct = `${Math.min(100, Math.max(4, ((preview.quietEndSec - preview.quietStartSec) / preview.axisMaxSec) * 100))}%`;
	const replyAfterSecond = Math.max(0, preview.replyStartSec - preview.secondMsgSec);
	const quietDurationText = formatSecShort(Math.max(0, preview.quietEndSec - preview.quietStartSec));

	const axisTicks: number[] = [];
	const step = preview.axisMaxSec <= 6 ? 1 : Math.ceil(preview.axisMaxSec / 5);
	for (let t = 0; t <= preview.axisMaxSec; t += step) {
		axisTicks.push(t);
	}

	return (
		<div className="flex flex-col gap-6 p-4">
			<section className="flex flex-col gap-3">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-sm font-semibold text-ink">
						{m.settings_sessions_preview_heading()}
					</h3>
					<Tag>{m.settings_sessions_preview_illustration()}</Tag>
				</div>

				<div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
					<div className="relative h-6 w-full">
						<span
							style={{ left: pct(0) }}
							className="absolute top-0 inline-flex h-6 items-center rounded-md bg-sunk px-2 text-xs text-ink-soft"
						>
							{m.settings_sessions_preview_msg1()}
						</span>
					</div>
					<div className="relative h-6 w-full">
						<span
							style={{ left: pct(preview.secondMsgSec) }}
							className="absolute top-0 inline-flex h-6 items-center rounded-md bg-sunk px-2 text-xs text-ink-soft"
						>
							{m.settings_sessions_preview_msg2()}
						</span>
					</div>
					<div className="relative h-6 w-full">
						<span
							style={{ left: pct(preview.quietStartSec), minWidth: quietWidthPct }}
							className="absolute top-0 inline-flex h-6 items-center whitespace-nowrap rounded-md bg-accent-soft px-2 text-xs font-medium text-accent-ink"
						>
							{m.settings_sessions_preview_quiet({ seconds: quietDurationText })}
						</span>
					</div>
					<div className="relative h-6 w-full">
						<span
							style={{
								left: pct(Math.max(0, preview.replyStartSec - 0.5)),
								maxWidth: "100%",
							}}
							className="absolute top-0 inline-flex h-6 items-center whitespace-nowrap rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground"
						>
							{m.settings_sessions_preview_reply()}
						</span>
					</div>
					<div className="mt-1 flex items-center justify-between border-t border-border pt-2 text-xs text-muted-foreground tabular-nums">
						{axisTicks.map((tick) => (
							<span key={tick}>{m.settings_sessions_preview_sec_tick({ seconds: String(tick) })}</span>
						))}
					</div>
				</div>

				<p className="text-xs leading-relaxed text-ink-soft">
					{preview.merged
						? m.settings_sessions_preview_together({
								seconds: formatSecShort(replyAfterSecond),
							})
						: m.settings_sessions_preview_separate({
								seconds: formatSecShort(replyAfterSecond),
							})}
				</p>
			</section>

			{dirty && Math.abs(deltaSec) >= 0.1 ? (
				<section className="flex flex-col gap-2 border-t border-border pt-4">
					<h3 className="text-sm font-semibold text-ink">
						{m.settings_sessions_preview_delta_heading()}
					</h3>
					<KeyValue
						items={[
							{
								id: "delta",
								label: m.settings_sessions_preview_reply(),
								value:
									deltaSec > 0
										? m.settings_sessions_preview_delta_slower({
												seconds: formatSecShort(deltaSec),
											})
										: m.settings_sessions_preview_delta_faster({
												seconds: formatSecShort(Math.abs(deltaSec)),
											}),
							},
						]}
					/>
				</section>
			) : null}

			<section className="flex flex-col gap-2 border-t border-border pt-4">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-sm font-semibold text-ink">
						{m.settings_sessions_unaffected_title()}
					</h3>
					<span className="text-xs text-muted-foreground tabular-nums">{overridden.length}</span>
				</div>
				<p className="text-xs text-muted-foreground">{m.settings_sessions_unaffected_hint()}</p>
				{overridden.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.settings_sessions_unaffected_empty()}</p>
				) : (
					<ul className="flex flex-col gap-0.5">
						{overridden.map((item) => (
							<ListRow
								key={item.conversationId}
								variant="nav"
								title={item.title}
								status={<ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" />}
								render={
									<Link
										to="/chat/$sessionId"
										params={{ sessionId: item.conversationId }}
									/>
								}
							/>
						))}
					</ul>
				)}
			</section>
		</div>
	);
}
