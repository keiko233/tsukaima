"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
	Copy,
	ExternalLink,
	Pause,
	Pencil,
	Play,
	X,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { ScheduleOccurrence } from "@tsukaima/contracts";
import {
	ConfirmDialog,
	Drawer,
	ErrorState,
	IconButton,
	KeyValue,
	PageHeader,
	SettingsGroup,
	Skeleton,
	StatusBadge,
	StatusIcon,
	Table,
	TextLink,
	useUnsavedGuard,
	type PageHeaderAction,
	type TableColumn,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { statusFromSchedule, statusFromScheduleOccurrence } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime, formatTimestamp } from "../../_modules/lib/format";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { ScheduleFormPanel } from "./schedule-form-panel";
import { useTickingNow } from "./tasks-data";
import {
	buildLast7Days,
	formatDurationCompact,
	formatOccurrenceDuration,
	formatRecurrence,
	formatRelativeFromNow,
	occurrenceTriggerLabel,
	scheduleActionLabel,
	scheduleCatchUpLabel,
} from "./tasks-format";

type FormMode = "edit" | "duplicate" | null;

export function ScheduleDetailPage() {
	const { scheduleId = "" } = useParams({ strict: false }) as { scheduleId?: string };
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const wide = useMediaQuery("(min-width: 1200px)");
	const unsavedGuard = useUnsavedGuard();
	const nowMs = useTickingNow(true, 60_000);

	const [formMode, setFormMode] = useState<FormMode>(null);
	const [runConfirmOpen, setRunConfirmOpen] = useState(false);
	const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);

	const detailQuery = useQuery(orpc.admin.schedules.get.queryOptions({ input: { scheduleId } }));
	const schedule = detailQuery.data ?? null;

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
	};

	const pauseMutation = useMutation(
		orpc.admin.schedules.pause.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await invalidate();
			},
		}),
	);

	const resumeMutation = useMutation(
		orpc.admin.schedules.resume.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await invalidate();
			},
		}),
	);

	const runNowMutation = useMutation(
		orpc.admin.schedules.runNow.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setRunConfirmOpen(false);
				toast.success(m.tasks_run_started());
				await invalidate();
			},
		}),
	);

	const cancelMutation = useMutation(
		orpc.admin.schedules.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setCancelConfirmOpen(false);
				toast.success(m.tasks_cancelled());
				await invalidate();
			},
		}),
	);

	const last7Days = useMemo(
		() => buildLast7Days(schedule?.occurrences ?? [], new Date(nowMs)),
		[nowMs, schedule?.occurrences],
	);

	if (detailQuery.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background p-6">
				<Skeleton variant="form" count={4} />
			</div>
		);
	}
	if (detailQuery.isError) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background p-6">
				<ErrorState
					variant="block"
					title={m.tasks_load_failed()}
					description={detailQuery.error.message}
					onRetry={() => void detailQuery.refetch()}
				/>
			</div>
		);
	}
	if (!schedule) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.tasks_v2_nav_schedules()}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>
				<div className="p-6 text-sm text-muted-foreground">{m.tasks_v2_schedule_not_found()}</div>
			</div>
		);
	}

	const statusSpec = statusFromSchedule(schedule.status);
	const isEditable = schedule.status === "active" || schedule.status === "paused";
	const sessionTo =
		schedule.actionKind === "workspace_turn" ? "/workspace/$sessionId" : "/chat/$sessionId";

	const handlePause = () => {
		void pauseMutation.mutateAsync({ scheduleId: schedule.id }).then(() => {
			toast.show({
				title: m.tasks_v2_schedule_pause_toast({ title: schedule.title }),
				undo: async () => {
					await resumeMutation.mutateAsync({ scheduleId: schedule.id });
				},
			});
		});
	};

	const handleResume = () => {
		void resumeMutation.mutateAsync({ scheduleId: schedule.id }).then(() => {
			toast.show({
				title: m.tasks_v2_schedule_resume_toast({ title: schedule.title }),
				undo: async () => {
					await pauseMutation.mutateAsync({ scheduleId: schedule.id });
				},
			});
		});
	};

	const actions: PageHeaderAction[] = [
		...(schedule.status !== "cancelled"
			? [
					{
						id: "run-now",
						label: m.tasks_v2_schedule_run_now(),
						icon: <Play aria-hidden="true" />,
						disabled: disconnected,
						onSelect: () => setRunConfirmOpen(true),
					},
				]
			: []),
		...(schedule.status === "active"
			? [
					{
						id: "pause",
						label: m.tasks_pause(),
						icon: <Pause aria-hidden="true" />,
						disabled: disconnected || pauseMutation.isPending,
						onSelect: handlePause,
					},
				]
			: schedule.status === "paused"
				? [
						{
							id: "resume",
							label: m.tasks_resume(),
							icon: <Play aria-hidden="true" />,
							disabled: disconnected || resumeMutation.isPending,
							onSelect: handleResume,
						},
					]
				: []),
		...(isEditable
			? [
					{
						id: "edit",
						label: m.tasks_v2_schedule_edit(),
						icon: <Pencil aria-hidden="true" />,
						primary: true,
						disabled: disconnected,
						onSelect: () => setFormMode("edit"),
					},
				]
			: []),
		{
			id: "duplicate",
			label: m.tasks_v2_schedule_duplicate(),
			icon: <Copy aria-hidden="true" />,
			overflow: true,
			disabled: disconnected,
			onSelect: () => setFormMode("duplicate"),
		},
		{
			id: "open-session",
			label: m.tasks_open_session(),
			icon: <ExternalLink aria-hidden="true" />,
			overflow: true,
			render: <Link to={sessionTo} params={{ sessionId: schedule.targetSessionId }} />,
		},
		...(schedule.status !== "cancelled"
			? [
					{
						id: "cancel-schedule",
						label: m.tasks_v2_schedule_cancel(),
						icon: <X aria-hidden="true" />,
						destructive: true,
						overflow: true,
						disabled: disconnected,
						onSelect: () => setCancelConfirmOpen(true),
					},
				]
			: []),
	];

	const ruleItems = [
		{
			id: "recurrence",
			label: m.tasks_recurrence(),
			value: formatRecurrence(schedule.recurrence),
		},
		{
			id: "timezone",
			label: m.tasks_time_zone(),
			value: schedule.timeZone,
		},
		{
			id: "catchUp",
			label: m.tasks_catch_up(),
			value: scheduleCatchUpLabel(schedule.catchUp),
		},
		{
			id: "quiet",
			label: m.tasks_respect_quiet_hours(),
			value: schedule.respectQuietHours
				? m.tasks_v2_schedule_quiet_on()
				: m.tasks_v2_schedule_quiet_off(),
		},
		...(schedule.maxRuns !== null
			? [
					{
						id: "maxRuns",
						label: m.tasks_v2_schedule_rule_max_runs(),
						value: String(schedule.maxRuns),
					},
				]
			: []),
		...(schedule.maxAttempts > 1
			? [
					{
						id: "maxAttempts",
						label: m.tasks_v2_schedule_rule_max_attempts(),
						value: String(schedule.maxAttempts),
					},
				]
			: []),
		...(schedule.graceMs > 0
			? [
					{
						id: "grace",
						label: m.tasks_v2_schedule_rule_grace(),
						value: formatDurationCompact(schedule.graceMs),
					},
				]
			: []),
		...(schedule.flexWindowMs !== null
			? [
					{
						id: "flex",
						label: m.tasks_v2_schedule_rule_flex(),
						value: formatDurationCompact(schedule.flexWindowMs),
					},
				]
			: []),
		...(schedule.cancelIfReplied
			? [
					{
						id: "cancelIfReplied",
						label: m.tasks_v2_schedule_rule_cancel_replied(),
						value: m.tasks_v2_schedule_rule_yes(),
					},
				]
			: []),
	];

	const columns: TableColumn<ScheduleOccurrence>[] = [
		{
			id: "time",
			header: m.tasks_v2_schedule_col_time(),
			cell: (occ) => (
				<span className="tabular-nums text-ink">{formatDateTime(occ.scheduledFor)}</span>
			),
		},
		{
			id: "result",
			header: m.tasks_v2_schedule_col_result(),
			cell: (occ) => {
				const spec = statusFromScheduleOccurrence(occ.status);
				return <StatusBadge state={spec.state} label={spec.label} />;
			},
		},
		{
			id: "note",
			header: m.tasks_v2_schedule_col_note(),
			cell: (occ) => (
				<div className="flex flex-wrap items-center gap-2">
					<span className={occ.error ? "text-destructive" : "text-muted-foreground"}>
						{occ.error ?? occurrenceTriggerLabel(occ.triggerKind)}
					</span>
					{occ.messageId ? (
						<TextLink
							render={
								<Link to={sessionTo} params={{ sessionId: schedule.targetSessionId }} />
							}
						>
							{m.tasks_v2_schedule_view_message()}
						</TextLink>
					) : null}
				</div>
			),
		},
		{
			id: "duration",
			header: m.tasks_v2_schedule_col_duration(),
			align: "end",
			cell: (occ) => (
				<span className="tabular-nums text-muted-foreground">
					{formatOccurrenceDuration(occ)}
				</span>
			),
		},
	];

	const closeForm = () => {
		unsavedGuard.run(() => setFormMode(null));
	};

	const formTitle =
		formMode === "edit" ? m.tasks_v2_form_title_edit() : m.tasks_v2_form_title_new();

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={schedule.title}
					meta={[
						m.tasks_v2_schedule_meta_detail({
							target: schedule.targetSessionTitle,
							action: scheduleActionLabel(schedule.actionKind),
						}),
						<StatusBadge key="status" state={statusSpec.state} label={statusSpec.label} />,
					]}
					actions={actions}
					{...(compact
						? {
								back: {
									label: m.shell_nav_tasks(),
									onBack: () => void navigate({ to: "/tasks" }),
								},
							}
						: {})}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto">
					<div className="mx-auto flex w-full max-w-form flex-col gap-7 px-6 py-5 max-md:px-4">
						<div className="flex flex-wrap items-start gap-8">
							<div className="space-y-1">
								<div className="text-xs font-medium text-muted-foreground">
									{m.tasks_v2_schedule_next_run()}
								</div>
								<div className="text-2xl font-semibold text-ink tabular-nums">
									{schedule.nextRunAt
										? formatTimestamp(schedule.nextRunAt)
										: m.tasks_v2_schedule_next_none()}
								</div>
								{schedule.nextRunAt ? (
									<div className="text-xs text-muted-foreground tabular-nums">
										{formatRelativeFromNow(schedule.nextRunAt, nowMs)}
									</div>
								) : null}
							</div>

							<div className="space-y-1.5">
								<div className="text-xs font-medium text-muted-foreground">
									{m.tasks_v2_schedule_last_7_days()}
								</div>
								<div className="flex items-center gap-2">
									{last7Days.map((day) => {
										const spec = day.worstStatus
											? statusFromScheduleOccurrence(day.worstStatus)
											: null;
										const cellClass =
											spec?.state === "ok"
												? "bg-success-soft text-success"
												: spec?.state === "bad"
													? "bg-destructive-soft text-destructive"
													: spec?.state === "unknown"
														? "bg-warning-soft text-warning"
														: "bg-sunk text-muted-foreground";
										return (
											<div key={day.dayKey} className="flex flex-col items-center gap-1">
												<span
													className={cn(
														"grid size-8 place-items-center rounded-lg",
														cellClass,
													)}
													title={spec ? (spec.label ?? day.worstStatus ?? "") : m.tasks_v2_occurrence_none()}
												>
													{spec ? (
														<StatusIcon state={spec.state} size={14} />
													) : (
														<span className="text-xs">—</span>
													)}
												</span>
												<span className="text-xs text-muted-foreground">{day.label}</span>
											</div>
										);
									})}
								</div>
							</div>
						</div>

						<SettingsGroup title={m.tasks_v2_schedule_what()}>
							<div className="px-4 py-3 text-base text-ink whitespace-pre-wrap break-words">
								{schedule.prompt}
							</div>
						</SettingsGroup>

						<SettingsGroup title={m.tasks_v2_schedule_rules()}>
							<div className="px-4 py-2">
								<KeyValue items={ruleItems} />
							</div>
						</SettingsGroup>

						<section className="space-y-2">
							<h2 className="text-base font-semibold text-ink">
								{m.tasks_v2_schedule_history()}
							</h2>
							{schedule.occurrences.length === 0 ? (
								<p className="text-sm text-muted-foreground">{m.tasks_occurrence_empty()}</p>
							) : (
								<Table
									label={m.tasks_v2_schedule_history()}
									columns={columns}
									rows={schedule.occurrences}
									rowKey={(occ) => occ.id}
								/>
							)}
						</section>
					</div>
				</div>
			</div>

			{formMode !== null && wide ? (
				<aside
					aria-label={formTitle}
					className="flex h-full min-h-0 w-inspector shrink-0 flex-col border-l border-border bg-sidebar"
				>
					<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
						<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">
							{formTitle}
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
							mode={formMode === "edit" ? "edit" : "create"}
							source={schedule}
							onCancel={closeForm}
							onSaved={(saved) => {
								setFormMode(null);
								if (saved.id !== schedule.id) {
									void navigate({
										to: "/tasks/schedules/$scheduleId",
										params: { scheduleId: saved.id },
									});
								}
							}}
						/>
					</div>
				</aside>
			) : null}

			{!wide ? (
				<Drawer
					open={formMode !== null}
					onOpenChange={(open) => {
						if (!open) closeForm();
					}}
					side={compact ? "bottom" : "right"}
					title={formTitle}
				>
					{formMode !== null ? (
						<ScheduleFormPanel
							mode={formMode === "edit" ? "edit" : "create"}
							source={schedule}
							onCancel={closeForm}
							onSaved={(saved) => {
								setFormMode(null);
								if (saved.id !== schedule.id) {
									void navigate({
										to: "/tasks/schedules/$scheduleId",
										params: { scheduleId: saved.id },
									});
								}
							}}
						/>
					) : null}
				</Drawer>
			) : null}

			<ConfirmDialog
				open={runConfirmOpen}
				onOpenChange={setRunConfirmOpen}
				tone="primary"
				title={m.tasks_v2_schedule_run_confirm_title({ title: schedule.title })}
				description={m.tasks_v2_schedule_run_confirm_body({
					target: schedule.targetSessionTitle,
				})}
				confirmLabel={m.tasks_v2_schedule_run_confirm_button()}
				confirmDisabled={disconnected}
				loading={runNowMutation.isPending}
				onConfirm={async () => {
					await runNowMutation.mutateAsync({ scheduleId: schedule.id });
				}}
			/>

			<ConfirmDialog
				open={cancelConfirmOpen}
				onOpenChange={setCancelConfirmOpen}
				title={m.tasks_v2_schedule_cancel_title({ title: schedule.title })}
				description={m.tasks_v2_schedule_cancel_body()}
				confirmLabel={m.tasks_v2_schedule_cancel()}
				confirmDisabled={disconnected}
				loading={cancelMutation.isPending}
				onConfirm={async () => {
					await cancelMutation.mutateAsync({ confirm: true, scheduleId: schedule.id });
				}}
			/>
		</div>
	);
}
