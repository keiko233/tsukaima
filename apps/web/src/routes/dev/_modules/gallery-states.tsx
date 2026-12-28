"use client";

import {
	Banner,
	Button,
	EmptyState,
	ErrorState,
	Skeleton,
	Spinner,
	StatusIcon,
	Switch,
	useToast,
} from "@tsukaima/ui";
import { CalendarClock, Plus, SearchX, WifiOff } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

export function StatesSection({ locale, onOpenKeyChange }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const toast = useToast();
	const [autoFollow, setAutoFollow] = useState(true);
	const [lastAction, setLastAction] = useState("");
	const [undoCount, setUndoCount] = useState(0);

	return (
		<div className="flex flex-col gap-4">
			<p className="text-sm text-muted-foreground">{t(m.gallery_states_intro)}</p>
			<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_first_empty)}
					</span>
					<div className="flex min-h-56 items-center justify-center rounded-xl border border-border bg-card">
						<EmptyState
							icon={<CalendarClock />}
							title={t(m.gallery_demo_schedule_empty_title)}
							description={t(m.gallery_demo_schedule_empty_desc)}
							action={
								<Button
									variant="primary"
									leadingIcon={<Plus />}
									onClick={() => onOpenKeyChange("dialog")}
								>
									{t(m.gallery_action_create_schedule)}
								</Button>
							}
						/>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_filtered_empty)}
					</span>
					<div className="flex min-h-56 items-center justify-center rounded-xl border border-border bg-card">
						<EmptyState
							icon={<SearchX />}
							title={t(m.gallery_demo_filtered_empty_title)}
							description={t(m.gallery_demo_filtered_empty_desc)}
							action={
								<Button
									variant="secondary"
									onClick={() => setLastAction(m.gallery_action_clear_filters(undefined, opts))}
								>
									{t(m.gallery_action_clear_filters)}
								</Button>
							}
						/>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_loading)}
					</span>
					<div className="flex min-h-56 items-center rounded-xl border border-border bg-card p-4">
						<Skeleton variant="rows" count={4} delayMs={0} />
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_partial_failure)}
					</span>
					<div className="overflow-hidden rounded-xl border border-border bg-card">
						<div className="flex items-center justify-between border-b border-border px-4 py-3 text-sm">
							<span className="inline-flex items-center gap-2 text-ink">
								<StatusIcon state="ok" size={14} />
								{t(m.gallery_demo_schedule_title)}
							</span>
							<span className="text-xs text-muted-foreground">
								{t(m.gallery_demo_meta_tomorrow)}
							</span>
						</div>
						<div className="flex items-center justify-between border-b border-border px-4 py-3 text-sm">
							<span className="inline-flex items-center gap-2 text-ink">
								<StatusIcon state="ok" size={14} />
								{t(m.gallery_demo_list_row_page_title)}
							</span>
							<span className="text-xs text-muted-foreground">
								{t(m.gallery_demo_meta_today)}
							</span>
						</div>
						<ErrorState
							variant="row"
							title={t(m.gallery_demo_partial_error_title)}
							description={t(m.gallery_demo_error_remote)}
							onRetry={() => setLastAction(t(m.gallery_demo_schedule_title))}
						/>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_disconnected)}
					</span>
					<div className="overflow-hidden rounded-xl border border-border bg-card">
						<Banner
							variant="bar"
							tone="warning"
							title={t(m.gallery_demo_disconnected_title)}
							action={
								<Button
									size="sm"
									variant="secondary"
									onClick={() => setLastAction(t(m.gallery_action_retry_now))}
								>
									{t(m.gallery_action_retry_now)}
								</Button>
							}
						/>
						<div className="flex flex-col gap-2 p-4 text-sm text-ink-soft">
							<p className="flex items-center gap-2">
								<WifiOff className="size-4 shrink-0 text-warning" aria-hidden="true" />
								{t(m.gallery_demo_disconnected_body)}
							</p>
							<p className="text-xs text-muted-foreground">
								{t(m.gallery_demo_disconnected_hint)}
							</p>
						</div>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_unsaved_leave)}
					</span>
					<div className="flex min-h-44 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4">
						<p className="text-sm text-ink-soft">{t(m.gallery_demo_save_bar_affects)}</p>
						<Button
							variant="secondary"
							onClick={() => onOpenKeyChange("unsaved-changes")}
						>
							{t(m.gallery_action_simulate_leave)}
						</Button>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_irreversible)}
					</span>
					<div className="flex min-h-36 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4">
						<p className="text-sm text-ink-soft">{t(m.gallery_demo_confirm_desc)}</p>
						<Button
							variant="danger"
							filled
							onClick={() => onOpenKeyChange("confirm-danger")}
						>
							{t(m.gallery_action_delete_session)}
						</Button>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_reversible)}
					</span>
					<div className="flex min-h-36 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4">
						<p className="text-xs tabular-nums text-muted-foreground">
							{m.gallery_demo_undo_count({ count: String(undoCount) }, opts)}
						</p>
						<Button
							variant="secondary"
							onClick={() =>
								toast.show({
									title: t(m.gallery_demo_toast_forgot),
									undo: () => {
										setUndoCount((prev) => prev + 1);
									},
								})
							}
						>
							{t(m.gallery_action_show_undo_toast)}
						</Button>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{t(m.gallery_state_saving_saved)}
					</span>
					<div className="flex min-h-36 flex-col gap-3 rounded-xl border border-border bg-card p-4">
						<div className="flex items-center justify-between gap-2">
							<span className="text-sm text-ink">{t(m.gallery_demo_label_auto_follow)}</span>
							<div className="flex items-center gap-2">
								<span className="inline-flex items-center gap-1 text-xs text-success">
									<StatusIcon state="ok" size={14} />
									{t(m.gallery_demo_saved)}
								</span>
								<Switch
									checked={autoFollow}
									onCheckedChange={setAutoFollow}
									aria-label={t(m.gallery_demo_label_auto_follow)}
								/>
							</div>
						</div>
						<div className="flex items-center justify-between gap-2 border-t border-border pt-3">
							<Spinner size={14} label={t(m.gallery_demo_saving)} showLabel />
							<Button variant="primary" loading size="sm">
								{t(m.gallery_action_save)}
							</Button>
						</div>
					</div>
				</div>
			</div>
			{lastAction ? (
				<p className="text-xs text-muted-foreground">
					{m.gallery_demo_last_action({ action: lastAction }, opts)}
				</p>
			) : null}
		</div>
	);
}
