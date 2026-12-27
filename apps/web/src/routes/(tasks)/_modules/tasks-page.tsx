"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
	ArrowLeft,
	CalendarClock,
	ExternalLink,
	Pencil,
	Pause,
	Play,
	Plus,
	RotateCcw,
	X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
	ScheduleDetail,
	ScheduleOccurrence,
	ScheduleRecurrence,
	ScheduleSummary,
} from "@tsukaima/contracts";
import { Checkbox } from "@tsukaima/ui/components/checkbox";
import { Button } from "@tsukaima/ui/components/button";
import { Input } from "@tsukaima/ui/components/input";
import { ConfirmDialog, Dialog, DialogContent, Switch, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";

const fieldClass =
	"h-8 w-full rounded-sm border border-line2 bg-transparent px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
const textareaClass =
	"min-h-20 w-full rounded-sm border border-line2 bg-transparent px-2 py-1.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

function statusLabel(status: ScheduleSummary["status"]): string {
	switch (status) {
		case "active":
			return m.tasks_status_active();
		case "paused":
			return m.tasks_status_paused();
		case "completed":
			return m.tasks_status_completed();
		case "cancelled":
			return m.tasks_status_cancelled();
		case "failed":
			return m.tasks_status_failed();
	}
}

function actionLabel(action: ScheduleSummary["actionKind"]): string {
	switch (action) {
		case "agent_turn":
			return m.tasks_action_agent();
		case "workspace_turn":
			return m.tasks_action_workspace();
		case "notify":
			return m.tasks_action_notify();
	}
}

function occurrenceLabel(status: ScheduleOccurrence["status"]): string {
	switch (status) {
		case "pending":
			return m.tasks_occurrence_pending();
		case "claimed":
			return m.tasks_occurrence_claimed();
		case "running":
			return m.tasks_occurrence_running();
		case "succeeded":
			return m.tasks_occurrence_succeeded();
		case "failed":
			return m.tasks_occurrence_failed();
		case "skipped":
			return m.tasks_occurrence_skipped();
		case "uncertain":
			return m.tasks_occurrence_uncertain();
		case "cancelled":
			return m.tasks_occurrence_cancelled();
	}
}

function recurrenceLabel(recurrence: ScheduleRecurrence): string {
	switch (recurrence.kind) {
		case "once":
			return `${m.tasks_recurrence_once()} · ${formatDateTime(recurrence.at)}`;
		case "interval":
			return `${m.tasks_recurrence_interval()} ${Math.round(recurrence.everyMs / 60_000)} min`;
		case "calendar": {
			const days =
				recurrence.daysOfWeek === undefined ? "" : ` · ${recurrence.daysOfWeek.join(", ")}`;
			return `${m.tasks_recurrence_calendar()} ${recurrence.time}${days}`;
		}
	}
}

function statusClass(status: ScheduleSummary["status"]): string {
	switch (status) {
		case "failed":
		case "cancelled":
			return "text-destructive";
		case "paused":
			return "text-warning";
		default:
			return "text-muted-foreground";
	}
}

function nextRunText(schedule: ScheduleSummary): string {
	return schedule.nextRunAt === null ? "—" : formatDateTime(schedule.nextRunAt);
}

function shortDuration(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** Right-aligned "when" text: terra when overdue, amber when due within the hour. */
function whenInfo(schedule: ScheduleSummary, now: number): { className: string; text: string } {
	if (schedule.status !== "active") {
		return { className: statusClass(schedule.status), text: statusLabel(schedule.status) };
	}
	if (schedule.nextRunAt === null) return { className: "text-muted-foreground", text: "—" };
	const diff = Date.parse(schedule.nextRunAt) - now;
	if (diff < 0) {
		return {
			className: "text-destructive",
			text: m.tasks_when_overdue({ duration: shortDuration(-diff) }),
		};
	}
	if (diff < 3_600_000) {
		return { className: "text-warning", text: m.tasks_when_in({ duration: shortDuration(diff) }) };
	}
	return { className: "text-muted-foreground", text: formatDateTime(schedule.nextRunAt) };
}

function occurrenceClass(status: ScheduleOccurrence["status"]): string {
	if (status === "failed") return "text-destructive";
	if (status === "uncertain") return "text-warning";
	return "text-ink";
}

export function TasksSidebar({
	onNavigate,
	selectedId,
}: {
	onNavigate: () => void;
	selectedId?: string;
}) {
	const navigate = useNavigate();
	const [filter, setFilter] = useState<"upcoming" | "overdue" | "paused" | "completed" | "all">(
		"upcoming",
	);
	const [search, setSearch] = useState("");
	const schedules = useQuery(orpc.admin.schedules.list.queryOptions({ input: { limit: 200 } }));
	const query = search.trim().toLowerCase();
	const now = Date.now();
	const visible = (schedules.data?.schedules ?? []).filter((schedule) => {
		if (
			filter === "upcoming" &&
			(schedule.status !== "active" ||
				(schedule.nextRunAt !== null && Date.parse(schedule.nextRunAt) < now))
		) {
			return false;
		}
		if (filter === "overdue") {
			return (
				schedule.status === "active" &&
				schedule.nextRunAt !== null &&
				Date.parse(schedule.nextRunAt) < now
			);
		}
		if (filter === "paused" && schedule.status !== "paused") return false;
		if (filter === "completed" && schedule.status !== "completed") return false;
		if (query.length === 0) return true;
		return (
			schedule.title.toLowerCase().includes(query) ||
			schedule.targetSessionTitle.toLowerCase().includes(query)
		);
	});

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-1.5 px-2.5 pt-2 pb-1.5">
				<Input aria-label={m.tasks_search()} placeholder={m.tasks_search()} value={search} onValueChange={setSearch} leadingIcon={<CalendarClock />} />
				<div className="flex flex-wrap gap-0.5">
					{(["upcoming", "overdue", "paused", "completed", "all"] as const).map((value) => (
						<Button key={value} variant={filter === value ? "secondary" : "ghost"} size="sm" onClick={() => setFilter(value)} className="h-6 rounded-md px-2 text-xs">
							{value === "upcoming"
								? m.tasks_filter_upcoming()
								: value === "overdue"
									? m.tasks_filter_overdue()
									: value === "paused"
										? m.tasks_filter_paused()
										: value === "completed"
											? m.tasks_filter_completed()
											: m.tasks_filter_all()}
						</Button>
					))}
				</div>
			</div>
			<div className="flex items-center justify-end px-2.5 pb-1 pt-0.5">
				<Button className="h-7 gap-0.5 rounded-md px-2 text-xs" size="sm" variant="secondary" onClick={() => {
						onNavigate();
						void navigate({ search: { create: true }, to: "/tasks/schedules" });
					}}>
					<Plus className="size-3" />
					{m.tasks_new()}
				</Button>
			</div>
			<div
				role="list"
				aria-label={m.tab_tasks()}
				className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3"
			>
				{schedules.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : schedules.isError ? (
					<div className="px-2 py-4 text-xs text-destructive">{m.tasks_load_failed()}</div>
				) : visible.length === 0 ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">
						{query.length > 0 ? m.tasks_no_results() : m.tasks_empty()}
					</div>
				) : (
					visible.map((schedule) => {
						const active = selectedId === schedule.id;
						const when = whenInfo(schedule, now);
						return (
							<button
								key={schedule.id}
								type="button"
								aria-current={active ? "page" : undefined}
								onClick={() => {
									onNavigate();
									void navigate({ params: { scheduleId: schedule.id }, to: "/tasks/schedules/$scheduleId" });
								}}
								className={cn(
									"mb-0.5 flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors",
									active ? "bg-line2 text-ink" : "text-ink hover:bg-hover",
								)}
							>
								<span className="flex min-w-0 items-baseline justify-between gap-2">
									<span className="min-w-0 truncate text-sm font-medium text-ink">
										{schedule.title}
									</span>
									<span
										className={cn("shrink-0 font-mono text-xs tabular-nums", when.className)}
									>
										{when.text}
									</span>
								</span>
								<span className="truncate font-mono text-xs text-muted-foreground">
									{recurrenceLabel(schedule.recurrence)}
								</span>
							</button>
						);
					})
				)}
			</div>
		</div>
	);
}

function TargetPicker({ onChange, value }: { onChange: (value: string) => void; value: string }) {
	const [search, setSearch] = useState("");
	const sessions = useQuery(
		orpc.admin.sessions.search.queryOptions({ input: { limit: 20, query: search } }),
	);
	const inList = (sessions.data ?? []).some((session) => session.id === value);
	const selectedSession = useQuery({
		...orpc.admin.sessions.get.queryOptions({ input: { sessionId: value } }),
		enabled: value.length > 0 && !inList,
	});
	const rows = useMemo(() => {
		const list = sessions.data ?? [];
		if (value.length === 0 || inList || !selectedSession.data) return list;
		return [
			{
				id: selectedSession.data.id,
				title: selectedSession.data.title,
				kind: selectedSession.data.kind,
			},
			...list,
		];
	}, [inList, selectedSession.data, sessions.data, value]);
	return (
		<div className="space-y-1.5">
			<Input aria-label={m.tasks_target_placeholder()} placeholder={m.tasks_target_placeholder()} value={search} onValueChange={setSearch} />
			<div className="max-h-32 divide-y divide-border overflow-y-auto border-y border-border">
				{rows.length === 0 ? (
					<p className="px-2 py-2 text-xs text-muted-foreground">{m.tasks_no_targets()}</p>
				) : (
					rows.map((session) => (
						<button
							key={session.id}
							type="button"
							aria-pressed={value === session.id}
							onClick={() => onChange(session.id)}
							className={cn(
								"flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs outline-none hover:bg-hover",
								value === session.id && "bg-accent-soft",
							)}
						>
							<span className="min-w-0 truncate">{session.title}</span>
							<span className="shrink-0 text-xs text-muted-foreground">{session.kind}</span>
						</button>
					))
				)}
			</div>
		</div>
	);
}

function CreateTaskForm({
	initialSessionId,
	onCreated,
}: {
	initialSessionId?: string;
	onCreated: (schedule: ScheduleDetail) => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [title, setTitle] = useState("");
	const [prompt, setPrompt] = useState("");
	const [targetSessionId, setTargetSessionId] = useState(initialSessionId ?? "");
	const [actionKind, setActionKind] = useState<"agent_turn" | "workspace_turn" | "notify">(
		"agent_turn",
	);
	const [recurrenceKind, setRecurrenceKind] = useState<"once" | "interval" | "calendar">("once");
	const [at, setAt] = useState("");
	const [everyMinutes, setEveryMinutes] = useState("60");
	const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 10));
	const [time, setTime] = useState("09:00");
	const [days, setDays] = useState<number[]>([]);
	const [timeZone, setTimeZone] = useState(
		Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
	);
	const [catchUp, setCatchUp] = useState<"skip" | "latest" | "all">("latest");
	const [respectQuietHours, setRespectQuietHours] = useState(false);
	const recurrence = useMemo<ScheduleRecurrence>(() => {
		if (recurrenceKind === "once") {
			return {
				at: at === "" ? new Date(Date.now() + 3_600_000).toISOString() : new Date(at).toISOString(),
				kind: "once",
			};
		}
		if (recurrenceKind === "interval") {
			return {
				anchorAt: new Date().toISOString(),
				everyMs: Math.max(1, Number(everyMinutes) || 60) * 60_000,
				kind: "interval",
			};
		}
		return {
			...(days.length === 0 ? {} : { daysOfWeek: days }),
			kind: "calendar",
			startDate,
			time,
		};
	}, [at, days, everyMinutes, recurrenceKind, startDate, time]);
	const preview = useQuery({
		...orpc.admin.schedules.preview.queryOptions({ input: { count: 5, recurrence, timeZone } }),
		enabled: timeZone.trim().length > 0,
	});
	const create = useMutation(
		orpc.admin.schedules.create.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (schedule) => {
				toast.success(m.tasks_created());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
				onCreated(schedule);
			},
		}),
	);
	return (
		<div className="space-y-3">
			<label className="block text-xs text-muted-foreground">
				<span className="mb-1 block">{m.tasks_title_label()}</span>
				<input
					className={fieldClass}
					value={title}
					onChange={(event) => setTitle(event.target.value)}
				/>
			</label>
			<label className="block text-xs text-muted-foreground">
				<span className="mb-1 block">{m.tasks_target()}</span>
				<TargetPicker value={targetSessionId} onChange={setTargetSessionId} />
			</label>
			<label className="block text-xs text-muted-foreground">
				<span className="mb-1 block">{m.tasks_action()}</span>
				<Select value={actionKind} onValueChange={(value) => setActionKind(value as typeof actionKind)}>
					<SelectTrigger aria-label={m.tasks_action()}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{([
						{ label: m.tasks_action_agent(), value: "agent_turn" },
						{ label: m.tasks_action_workspace(), value: "workspace_turn" },
						{ label: m.tasks_action_notify(), value: "notify" },
					]).map((option) => (
							<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</label>
			<label className="block text-xs text-muted-foreground">
				<span className="mb-1 block">{m.tasks_prompt_label()}</span>
				<textarea
					className={textareaClass}
					value={prompt}
					onChange={(event) => setPrompt(event.target.value)}
				/>
			</label>
			<div className="grid grid-cols-2 gap-2">
				<label className="block text-xs text-muted-foreground">
					<span className="mb-1 block">{m.tasks_recurrence()}</span>
					<Select value={recurrenceKind} onValueChange={(value) => setRecurrenceKind(value as typeof recurrenceKind)}>
						<SelectTrigger aria-label={m.tasks_recurrence()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
						{ label: m.tasks_recurrence_once(), value: "once" },
						{ label: m.tasks_recurrence_interval(), value: "interval" },
						{ label: m.tasks_recurrence_calendar(), value: "calendar" },
					]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</label>
				<label className="block text-xs text-muted-foreground">
					<span className="mb-1 block">{m.tasks_time_zone()}</span>
					<input
						className={fieldClass}
						value={timeZone}
						onChange={(event) => setTimeZone(event.target.value)}
					/>
				</label>
			</div>
			{recurrenceKind === "once" ? (
				<label className="block text-xs text-muted-foreground">
					<span className="mb-1 block">{m.tasks_at()}</span>
					<input
						className={fieldClass}
						type="datetime-local"
						value={at}
						onChange={(event) => setAt(event.target.value)}
					/>
				</label>
			) : recurrenceKind === "interval" ? (
				<label className="block text-xs text-muted-foreground">
					<span className="mb-1 block">{m.tasks_every_minutes()}</span>
					<input
						className={fieldClass}
						min={1}
						type="number"
						value={everyMinutes}
						onChange={(event) => setEveryMinutes(event.target.value)}
					/>
				</label>
			) : (
				<div className="grid grid-cols-2 gap-2">
					<label className="block text-xs text-muted-foreground">
						<span className="mb-1 block">{m.tasks_start_date()}</span>
						<input
							className={fieldClass}
							type="date"
							value={startDate}
							onChange={(event) => setStartDate(event.target.value)}
						/>
					</label>
					<label className="block text-xs text-muted-foreground">
						<span className="mb-1 block">{m.tasks_local_time()}</span>
						<input
							className={fieldClass}
							type="time"
							value={time}
							onChange={(event) => setTime(event.target.value)}
						/>
					</label>
				</div>
			)}
			{recurrenceKind === "calendar" ? (
				<fieldset className="space-y-1">
					<legend className="text-xs text-muted-foreground">{m.tasks_weekdays()}</legend>
					<div className="flex flex-wrap gap-x-3 gap-y-1.5">
						{["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => (
							<Checkbox
								key={label}
								checked={days.includes(day)}
								label={label}
								onCheckedChange={(checked) =>
									setDays((current) =>
										checked
											? [...current, day].toSorted()
											: current.filter((value) => value !== day),
									)
								}
								className="text-xs"
							/>
						))}
					</div>
				</fieldset>
			) : null}
			<div className="grid grid-cols-2 gap-2">
				<label className="block text-xs text-muted-foreground">
					<span className="mb-1 block">{m.tasks_catch_up()}</span>
					<Select value={catchUp} onValueChange={(value) => setCatchUp(value as typeof catchUp)}>
						<SelectTrigger aria-label={m.tasks_catch_up()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
						{ label: m.tasks_catch_up_skip(), value: "skip" },
						{ label: m.tasks_catch_up_latest(), value: "latest" },
						{ label: m.tasks_catch_up_all(), value: "all" },
					]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</label>
				<div className="flex items-end pb-1">
					<Switch
						checked={respectQuietHours}
						label={m.tasks_respect_quiet_hours()}
						onCheckedChange={setRespectQuietHours}
					/>
				</div>
			</div>
			<div className="border-s-2 border-border ps-3">
				<p className="text-sm font-medium text-muted-foreground">
					{m.tasks_preview()}
				</p>
				<p className="mt-1 font-mono text-xs leading-5 text-ink">
					{(preview.data?.nextRuns ?? []).map((run) => formatDateTime(run)).join(" · ") || "—"}
				</p>
			</div>
			<div className="flex justify-end gap-2">
				<Button variant="primary" disabled={
						create.isPending ||
						title.trim().length === 0 ||
						prompt.trim().length === 0 ||
						targetSessionId.length === 0
					} size="sm" onClick={() =>
						create.mutate({
							actionKind,
							catchUp,
							prompt: prompt.trim(),
							recurrence,
							respectQuietHours,
							targetSessionId,
							timeZone: timeZone.trim(),
							title: title.trim(),
						})
					}>
					{m.tasks_create()}
				</Button>
			</div>
		</div>
	);
}

export function TasksIndexPage() {
	const navigate = useNavigate();
	const { mobile, showSidebar } = useShellNavigation();
	const search = useSearch({ strict: false }) as {
		create?: boolean;
		sessionId?: string;
		tab?: string;
	};
	const [createOpen, setCreateOpen] = useState(() => search.create === true);
	useEffect(() => {
		if (search.create === true) setCreateOpen(true);
	}, [search.create]);
	const handleCreateOpenChange = (open: boolean) => {
		setCreateOpen(open);
		if (!open && search.create === true) {
			const nextSearch = { ...search };
			delete nextSearch.create;
			void navigate({ replace: true, search: nextSearch, to: "/tasks/schedules" });
		}
	};
	const schedules = useQuery(
		orpc.admin.schedules.list.queryOptions({
			input: {
				limit: 200,
				...(search.sessionId === undefined ? {} : { sessionId: search.sessionId }),
			},
		}),
	);
	const visibleSchedules = schedules.data?.schedules ?? [];
	const now = Date.now();
	return (
		<div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-4 py-5 sm:px-5">
			{mobile ? (
				<Button
					className="mb-2 -ml-2 self-start"
					leadingIcon={<ArrowLeft aria-hidden="true" />}
					onClick={showSidebar}
					size="sm"
					variant="ghost"
				>
					{m.shell_nav_tasks()}
				</Button>
			) : null}
			<div className="mb-4 flex items-center justify-between gap-2">
				<h1 className="text-xl font-semibold text-ink">{m.tasks_title()}</h1>
				<Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
					<Plus className="size-3.5" />
					{m.tasks_new()}
				</Button>
			</div>
			{schedules.isPending ? (
				<p className="text-sm text-muted-foreground">{m.loading()}</p>
			) : schedules.isError ? (
				<p className="text-sm text-destructive">{m.tasks_load_failed()}</p>
			) : visibleSchedules.length === 0 ? (
				<div className="py-10 text-center">
					<p className="text-base font-semibold text-ink">{m.tasks_empty_title()}</p>
					<p className="mt-1 text-xs text-muted-foreground">{m.tasks_empty()}</p>
				</div>
			) : (
				<div className="divide-y divide-border rounded-xl border border-border">
					{visibleSchedules.map((schedule) => {
						const when = whenInfo(schedule, now);
						return (
							<Link
								key={schedule.id}
								to="/tasks/schedules/$scheduleId"
								params={{ scheduleId: schedule.id }}
								className="flex items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-hover focus-visible:bg-hover"
							>
								<span className="min-w-0 flex-1">
									<span className="block truncate text-sm font-medium text-ink">
										{schedule.title}
									</span>
									<span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
										{schedule.targetSessionTitle} · {actionLabel(schedule.actionKind)} ·{" "}
										{recurrenceLabel(schedule.recurrence)}
									</span>
								</span>
								<span
									className={cn("shrink-0 text-right font-mono text-xs tabular-nums", when.className)}
								>
									{when.text}
								</span>
							</Link>
						);
					})}
				</div>
			)}
			<Dialog open={createOpen} onOpenChange={handleCreateOpenChange}>
				<DialogContent title={m.tasks_new()} size="md">
					<CreateTaskForm
						key={search.sessionId ?? "none"}
						{...(search.sessionId === undefined ? {} : { initialSessionId: search.sessionId })}
						onCreated={(schedule) => {
							handleCreateOpenChange(false);
							void navigate({ params: { scheduleId: schedule.id }, to: "/tasks/schedules/$scheduleId" });
						}}
					/>
				</DialogContent>
			</Dialog>
		</div>
	);
}

export function TaskDetailPage() {
	const { scheduleId = "" } = useParams({ strict: false }) as { scheduleId?: string };
	const { mobile, showSidebar } = useShellNavigation();
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const detail = useQuery(orpc.admin.schedules.get.queryOptions({ input: { scheduleId } }));
	const [cancelOpen, setCancelOpen] = useState(false);
	const [editOpen, setEditOpen] = useState(false);
	const [editTitle, setEditTitle] = useState("");
	const [editPrompt, setEditPrompt] = useState("");
	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
	};
	const pause = useMutation(
		orpc.admin.schedules.pause.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tasks_paused());
				await invalidate();
			},
		}),
	);
	const resume = useMutation(
		orpc.admin.schedules.resume.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tasks_resumed());
				await invalidate();
			},
		}),
	);
	const runNow = useMutation(
		orpc.admin.schedules.runNow.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tasks_run_started());
				await invalidate();
			},
		}),
	);
	const cancel = useMutation(
		orpc.admin.schedules.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tasks_cancelled());
				setCancelOpen(false);
				await invalidate();
			},
		}),
	);
	const update = useMutation(
		orpc.admin.schedules.update.mutationOptions({
			onError: (error) =>
				toast.error(m.tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tasks_updated());
				setEditOpen(false);
				await invalidate();
			},
		}),
	);
	useEffect(() => {
		if (detail.data === null) void navigate({ to: "/tasks/schedules" });
	}, [detail.data, navigate]);
	if (detail.isPending) {
		return <p className="px-4 py-6 text-xs text-muted-foreground">{m.loading()}</p>;
	}
	if (detail.isError) {
		return <p className="px-4 py-6 text-xs text-destructive">{detail.error.message}</p>;
	}
	if (detail.data === null || detail.data === undefined) return null;
	const schedule = detail.data;
	const editable = schedule.status === "active" || schedule.status === "paused";
	const meta: [string, string][] = [
		[m.tasks_next_run(), nextRunText(schedule)],
		[m.tasks_recurrence(), recurrenceLabel(schedule.recurrence)],
		[m.tasks_target(), schedule.targetSessionTitle],
		[m.tasks_time_zone(), schedule.timeZone],
		[m.tasks_catch_up(), schedule.catchUp],
	];
	return (
		<div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-4 py-5 sm:px-5">
			{mobile ? (
				<Button
					className="mb-2 -ml-2 self-start"
					leadingIcon={<ArrowLeft aria-hidden="true" />}
					onClick={showSidebar}
					size="sm"
					variant="ghost"
				>
					{m.shell_nav_tasks()}
				</Button>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<h1 className="min-w-0 truncate text-xl font-semibold text-ink">{schedule.title}</h1>
				{schedule.status === "active" ? null : (
					<span className={cn("text-xs", statusClass(schedule.status))}>
						{statusLabel(schedule.status)}
					</span>
				)}
				<div className="ms-auto flex flex-wrap items-center gap-1.5">
					<Link
						to={
							schedule.targetSessionId.startsWith("workspace")
								? "/workspace/$sessionId"
								: "/chat/$sessionId"
						}
						params={{ sessionId: schedule.targetSessionId }}
						className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-ink"
					>
						<ExternalLink className="size-3" aria-hidden="true" />
						{m.tasks_open_session()}
					</Link>
					{schedule.status === "active" ? (
						<Button size="sm" variant="secondary" onClick={() => pause.mutate({ scheduleId })}>
							<Pause className="size-3" />
							{m.tasks_pause()}
						</Button>
					) : null}
					{schedule.status === "paused" ? (
						<Button size="sm" variant="secondary" onClick={() => resume.mutate({ scheduleId })}>
							<Play className="size-3" />
							{m.tasks_resume()}
						</Button>
					) : null}
					{schedule.status !== "cancelled" ? (
						<Button size="sm" variant="secondary" onClick={() => {
								setEditTitle(schedule.title);
								setEditPrompt(schedule.prompt);
								setEditOpen(true);
							}}>
							<Pencil className="size-3" />
							{m.tasks_edit()}
						</Button>
					) : null}
					{schedule.status !== "cancelled" ? (
						<Button size="sm" variant="secondary" className="text-destructive" onClick={() => setCancelOpen(true)}>
							<X className="size-3" />
							{m.tasks_cancel()}
						</Button>
					) : null}
					{editable ? (
						<Button variant="primary" size="sm" onClick={() => runNow.mutate({ scheduleId })}>
							<RotateCcw className="size-3" />
							{m.tasks_run_now()}
						</Button>
					) : null}
				</div>
			</div>

			<dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2 text-sm">
				{meta.map(([label, value]) => (
					<div key={label} className="min-w-0">
						<dt className="text-xs text-muted-foreground">{label}</dt>
						<dd className="truncate font-mono text-xs text-ink tabular-nums">{value}</dd>
					</div>
				))}
			</dl>

			<section className="mt-6">
				<h3 className="text-sm font-medium text-muted-foreground">{m.tasks_prompt_label()}</h3>
				<p className="mt-2 rounded-xl border border-border bg-sidebar px-4 py-3.5 text-sm leading-6 whitespace-pre-wrap text-ink">
					{schedule.prompt}
				</p>
			</section>

			<section className="mt-6">
				<h3 className="text-sm font-medium text-muted-foreground">{m.tasks_occurrences()}</h3>
				{schedule.occurrences.length === 0 ? (
					<p className="mt-2 text-xs text-muted-foreground">{m.tasks_occurrence_empty()}</p>
				) : (
					<div className="mt-2 overflow-x-auto rounded-xl border border-border">
						<table className="w-full min-w-[520px] border-collapse text-xs">
							<tbody className="divide-y divide-border">
								{schedule.occurrences.map((occurrence) => (
									<tr key={occurrence.id}>
										<td className="px-4 py-2 font-mono text-muted-foreground tabular-nums">
											{formatDateTime(occurrence.scheduledFor)}
										</td>
										<td className={cn("px-2 py-2", occurrenceClass(occurrence.status))}>
											{occurrenceLabel(occurrence.status)}
										</td>
										<td className="max-w-64 truncate px-2 py-2 text-muted-foreground">
											{occurrence.error ?? ""}
										</td>
										<td className="px-4 py-2 text-right font-mono text-muted-foreground tabular-nums">
											{occurrence.attempt}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
			<Dialog open={editOpen} onOpenChange={setEditOpen}>
				<DialogContent
					title={m.tasks_edit()}
					dismissible={!update.isPending}
					footer={
						<>
							<Button variant="ghost" size="sm" onClick={() => setEditOpen(false)}>
								{m.cancel()}
							</Button>
							<Button
								variant="primary"
								size="sm"
								loading={update.isPending}
								disabled={
									update.isPending || editTitle.trim().length === 0 || editPrompt.trim().length === 0
								}
								onClick={() =>
									update.mutate({
										prompt: editPrompt.trim(),
										scheduleId,
										title: editTitle.trim(),
									})
								}
							>
								{m.tasks_save()}
							</Button>
						</>
					}
				>
					<label className="block text-xs text-muted-foreground">
						<span className="mb-1 block">{m.tasks_title_label()}</span>
						<input
							className={fieldClass}
							value={editTitle}
							onChange={(event) => setEditTitle(event.target.value)}
						/>
					</label>
					<label className="block text-xs text-muted-foreground">
						<span className="mb-1 block">{m.tasks_prompt_label()}</span>
						<textarea
							className={textareaClass}
							value={editPrompt}
							onChange={(event) => setEditPrompt(event.target.value)}
						/>
					</label>
				</DialogContent>
			</Dialog>
			<ConfirmDialog
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={m.tasks_cancel()}
				description={m.tasks_cancel_confirm()}
				confirmLabel={m.tasks_cancel()}
				loading={cancel.isPending}
				onConfirm={() => cancel.mutate({ confirm: true, scheduleId })}
			/>
		</div>
	);
}
