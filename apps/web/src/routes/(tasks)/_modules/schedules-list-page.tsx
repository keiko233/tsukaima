"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { CalendarClock, Plus, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ScheduleDetail, ScheduleSummary } from "@tsukaima/contracts";
import {
	Button,
	Chip,
	ConfirmDialog,
	Drawer,
	EmptyState,
	ErrorState,
	IconButton,
	ListRow,
	PageHeader,
	SectionBand,
	Skeleton,
	StatusIcon,
	Toolbar,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { statusFromSchedule } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { joinList } from "../../_modules/lib/format";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { ScheduleFormPanel } from "./schedule-form-panel";
import { schedulesListQueryOptions, useTickingNow } from "./tasks-data";
import {
	formatDurationCompact,
	formatNextRunTime,
	formatRecurrence,
	formatRelativeFromNow,
} from "./tasks-format";

type ScheduleFilter = "all" | "upcoming" | "overdue" | "paused" | "completed";

type SchedulesSearch = {
	create?: boolean;
	sessionId?: string;
};

function matchesScheduleFilter(
	schedule: ScheduleSummary,
	filter: ScheduleFilter,
	nowMs: number,
): boolean {
	if (filter === "all") return true;
	if (filter === "paused") return schedule.status === "paused";
	if (filter === "completed") return schedule.status === "completed";
	if (filter === "overdue") {
		return (
			schedule.status === "active" &&
			schedule.nextRunAt !== null &&
			Date.parse(schedule.nextRunAt) < nowMs
		);
	}
	return (
		schedule.status === "active" &&
		(schedule.nextRunAt === null || Date.parse(schedule.nextRunAt) >= nowMs)
	);
}

export function SchedulesListPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const wide = useMediaQuery("(min-width: 1200px)");
	const unsavedGuard = useUnsavedGuard();
	const search = useSearch({ strict: false }) as SchedulesSearch;

	const [filter, setFilter] = useState<ScheduleFilter>("all");
	const [runConfirmTarget, setRunConfirmTarget] = useState<ScheduleDetail | null>(null);
	const runningRef = useRef(false);
	const nowMs = useTickingNow(true, 60_000);

	const schedulesQuery = useQuery(schedulesListQueryOptions(search.sessionId));
	const allSchedules = schedulesQuery.data?.schedules ?? [];

	const runNow = useMutation(
		orpc.admin.schedules.runNow.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setRunConfirmTarget(null);
				toast.success(m.tasks_run_started());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
			},
		}),
	);

	const pausedCount = useMemo(
		() => allSchedules.filter((s) => s.status === "paused").length,
		[allSchedules],
	);
	const filtered = useMemo(
		() => allSchedules.filter((s) => matchesScheduleFilter(s, filter, nowMs)),
		[allSchedules, filter, nowMs],
	);
	const failedSchedules = useMemo(
		() => filtered.filter((s) => s.status === "failed"),
		[filtered],
	);
	const regularSchedules = useMemo(
		() => filtered.filter((s) => s.status !== "failed"),
		[filtered],
	);

	const createOpen = search.create === true;
	const setCreateOpen = (open: boolean) => {
		const next: SchedulesSearch = { ...search };
		if (open) next.create = true;
		else delete next.create;
		void navigate({ to: "/tasks/schedules", search: next, replace: !open });
	};

	const closeForm = () => {
		unsavedGuard.run(() => setCreateOpen(false));
	};

	const renderRow = (schedule: ScheduleSummary) => {
		const pres = statusFromSchedule(schedule.status);
		const isOverdue =
			schedule.status === "active" &&
			schedule.nextRunAt !== null &&
			Date.parse(schedule.nextRunAt) < nowMs;
		const overdueDuration =
			isOverdue && schedule.nextRunAt
				? formatDurationCompact(nowMs - Date.parse(schedule.nextRunAt))
				: null;

		return (
			<ListRow
				key={schedule.id}
				variant="page"
				leading={<StatusIcon state={pres.state} size={18} />}
				title={schedule.title}
				description={joinList([
					schedule.targetSessionTitle,
					formatRecurrence(schedule.recurrence),
				])}
				status={
					schedule.status === "paused" ? (
						<span className="text-xs text-muted-foreground">{m.tasks_status_paused()}</span>
					) : schedule.nextRunAt ? (
						<div className="flex flex-col items-end tabular-nums">
							<span className={isOverdue ? "text-sm text-destructive" : "text-sm text-ink"}>
								{formatNextRunTime(schedule.nextRunAt, new Date(nowMs))}
							</span>
							<span className={isOverdue ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
								{overdueDuration
									? m.tasks_when_overdue({ duration: overdueDuration })
									: formatRelativeFromNow(schedule.nextRunAt, nowMs)}
							</span>
						</div>
					) : undefined
				}
				render={
					<Link to="/tasks/schedules/$scheduleId" params={{ scheduleId: schedule.id }} />
				}
			/>
		);
	};

	const metaLabel =
		allSchedules.length === 1
			? m.tasks_v2_schedules_meta_one({ paused: pausedCount })
			: m.tasks_v2_schedules_meta({ count: allSchedules.length, paused: pausedCount });

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.tasks_v2_nav_schedules()}
					meta={[metaLabel]}
					actions={[
						{
							id: "new-schedule",
							label: m.tasks_v2_new_schedule(),
							icon: <Plus aria-hidden="true" />,
							primary: true,
							disabled: disconnected,
							onSelect: () => setCreateOpen(true),
						},
					]}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>

				<Toolbar
					label={m.tasks_v2_nav_schedules()}
					leading={
						<div className="flex flex-wrap items-center gap-1.5 touch:gap-2">
							{(["all", "upcoming", "overdue", "paused", "completed"] as const).map((key) => (
								<Chip
									key={key}
									selected={filter === key}
									onSelectedChange={() => setFilter(key)}
								>
									{key === "all"
										? m.tasks_filter_all()
										: key === "upcoming"
											? m.tasks_filter_upcoming()
											: key === "overdue"
												? m.tasks_filter_overdue()
												: key === "paused"
													? m.tasks_filter_paused()
													: m.tasks_filter_completed()}
								</Chip>
							))}
						</div>
					}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto">
					{schedulesQuery.isPending ? (
						<div className="p-6">
							<Skeleton variant="rows" count={5} />
						</div>
					) : schedulesQuery.isError ? (
						<div className="p-6">
							<ErrorState
								variant="block"
								title={m.tasks_load_failed()}
								description={schedulesQuery.error.message}
								onRetry={() => void schedulesQuery.refetch()}
							/>
						</div>
					) : filtered.length === 0 ? (
						<div className="grid h-full place-items-center p-6">
							<EmptyState
								icon={<CalendarClock aria-hidden="true" />}
								title={filter === "all" ? m.tasks_empty_title() : m.tasks_no_results()}
								description={filter === "all" ? m.tasks_empty() : undefined}
								action={
									filter === "all" ? (
										<Button
											variant="primary"
											disabled={disconnected}
											onClick={() => setCreateOpen(true)}
										>
											{m.tasks_v2_new_schedule()}
										</Button>
									) : (
										<Button variant="secondary" onClick={() => setFilter("all")}>
											{m.tasks_v2_clear_filters()}
										</Button>
									)
								}
							/>
						</div>
					) : (
						<div className="pb-6">
							{failedSchedules.length > 0 ? (
								<section aria-label={m.tasks_v2_group_attention()}>
									<SectionBand count={failedSchedules.length}>
										{m.tasks_v2_group_attention()}
									</SectionBand>
									<ul className="flex flex-col">{failedSchedules.map(renderRow)}</ul>
								</section>
							) : null}
							{regularSchedules.length > 0 ? (
								<ul className="flex flex-col">{regularSchedules.map(renderRow)}</ul>
							) : null}
						</div>
					)}
				</div>
			</div>

			{createOpen && wide ? (
				<aside
					aria-label={m.tasks_v2_form_title_new()}
					className="flex h-full min-h-0 w-inspector shrink-0 flex-col border-l border-border bg-sidebar"
				>
					<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
						<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">
							{m.tasks_v2_form_title_new()}
						</h2>
						<IconButton
							size="sm"
							label={m.tasks_v2_close_panel()}
							icon={<X aria-hidden="true" />}
							onClick={closeForm}
						/>
					</header>
					<div className="min-h-0 flex-1">
						<ScheduleFormPanel
							mode="create"
							{...(search.sessionId ? { initialSessionId: search.sessionId } : {})}
							onCancel={closeForm}
							onSaved={(created) => {
								void navigate({
									to: "/tasks/schedules/$scheduleId",
									params: { scheduleId: created.id },
								});
							}}
							onRequestRunNow={(created) => setRunConfirmTarget(created)}
						/>
					</div>
				</aside>
			) : null}

			{!wide ? (
				<Drawer
					open={createOpen}
					onOpenChange={(open) => {
						if (!open) closeForm();
					}}
					side={compact ? "bottom" : "right"}
					title={m.tasks_v2_form_title_new()}
				>
					<ScheduleFormPanel
						mode="create"
						{...(search.sessionId ? { initialSessionId: search.sessionId } : {})}
						onCancel={closeForm}
						onSaved={(created) => {
							void navigate({
								to: "/tasks/schedules/$scheduleId",
								params: { scheduleId: created.id },
							});
						}}
						onRequestRunNow={(created) => setRunConfirmTarget(created)}
					/>
				</Drawer>
			) : null}

			<ConfirmDialog
				open={runConfirmTarget !== null}
				onOpenChange={(open) => {
					if (!open) setRunConfirmTarget(null);
				}}
				tone="primary"
				title={m.tasks_v2_schedule_run_confirm_title({
					title: runConfirmTarget?.title ?? "",
				})}
				description={m.tasks_v2_schedule_run_confirm_body({
					target: runConfirmTarget?.targetSessionTitle ?? "",
				})}
				confirmLabel={m.tasks_v2_schedule_run_confirm_button()}
				confirmDisabled={disconnected}
				loading={runNow.isPending}
				onConfirm={async () => {
					if (!runConfirmTarget || runningRef.current || runNow.isPending) return;
					runningRef.current = true;
					try {
						await runNow.mutateAsync({ scheduleId: runConfirmTarget.id });
					} finally {
						runningRef.current = false;
					}
				}}
			/>
		</div>
	);
}
