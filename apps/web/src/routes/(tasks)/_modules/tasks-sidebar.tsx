"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
	Activity,
	CalendarClock,
	History,
	Plus,
	Search,
	Target,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
	Chip,
	ErrorState,
	IconButton,
	Input,
	ListRow,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	SectionLabel,
	SegmentedControl,
	SidebarHeader,
	Skeleton,
	StatusIcon,
} from "@tsukaima/ui";
import { statusFromSchedule } from "@/lib/status";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp, joinList } from "../../_modules/lib/format";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useShellActions } from "../../_modules/shell/shell-navigation";
import { GoalsSidebar } from "../../(goals)/_modules/goals-sidebar";
import { schedulesListQueryOptions, useTasksSidebarCounts } from "./tasks-data";
import { formatNextRunTime, formatRecurrence, type TasksSourceFilter } from "./tasks-format";
import { TasksMobileList, type TasksCompactSection } from "./tasks-mobile-list";

function selectedSegment(pathname: string, prefix: string): string | undefined {
	if (!pathname.startsWith(prefix)) return undefined;
	const encoded = pathname.slice(prefix.length).split("/")[0];
	if (!encoded) return undefined;
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}

function SchedulesSidebarList({
	selectedId,
	onNavigate,
}: {
	readonly selectedId?: string;
	readonly onNavigate: () => void;
}) {
	const [search, setSearch] = useState("");
	const schedulesQuery = useQuery(schedulesListQueryOptions());
	const needle = search.trim().toLowerCase();

	const { failed, regular } = useMemo(() => {
		const list = (schedulesQuery.data?.schedules ?? []).filter((s) => {
			if (!needle) return true;
			return (
				s.title.toLowerCase().includes(needle) ||
				s.targetSessionTitle.toLowerCase().includes(needle)
			);
		});
		return {
			failed: list.filter((s) => s.status === "failed"),
			regular: list.filter((s) => s.status !== "failed"),
		};
	}, [needle, schedulesQuery.data?.schedules]);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 px-3 py-2.5">
				<Input
					size="sm"
					type="search"
					leadingIcon={<Search aria-hidden="true" />}
					aria-label={m.tasks_v2_search_schedules()}
					placeholder={m.tasks_v2_search_schedules()}
					value={search}
					onValueChange={setSearch}
				/>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{schedulesQuery.isPending ? (
					<div className="p-2">
						<Skeleton variant="rows" count={4} />
					</div>
				) : schedulesQuery.isError ? (
					<ErrorState
						variant="row"
						title={m.tasks_load_failed()}
						onRetry={() => void schedulesQuery.refetch()}
					/>
				) : failed.length === 0 && regular.length === 0 ? (
					<p className="px-2 py-4 text-xs text-muted-foreground">
						{needle ? m.tasks_no_results() : m.tasks_empty()}
					</p>
				) : (
					<>
						{regular.length > 0 ? (
							<ul className="flex flex-col gap-0.5">
								{regular.map((schedule) => (
									<ListRow
										key={schedule.id}
										variant="item"
										selected={selectedId === schedule.id}
										leading={
											<StatusIcon state={statusFromSchedule(schedule.status).state} size={14} />
										}
										title={schedule.title}
										description={joinList([
											schedule.targetSessionTitle,
											formatRecurrence(schedule.recurrence),
										])}
										meta={
											schedule.status === "paused"
												? m.tasks_status_paused()
												: schedule.nextRunAt
													? formatNextRunTime(schedule.nextRunAt)
													: undefined
										}
										render={
											<Link
												to="/tasks/schedules/$scheduleId"
												params={{ scheduleId: schedule.id }}
												onClick={onNavigate}
											/>
										}
									/>
								))}
							</ul>
						) : null}
						{failed.length > 0 ? (
							<div className="mt-2">
								<SectionLabel count={failed.length}>{m.tasks_v2_group_attention()}</SectionLabel>
								<ul className="flex flex-col gap-0.5">
									{failed.map((schedule) => (
										<ListRow
											key={schedule.id}
											variant="item"
											selected={selectedId === schedule.id}
											leading={<StatusIcon state="bad" size={14} />}
											title={schedule.title}
											description={schedule.targetSessionTitle}
											meta={
												schedule.lastRunAt ? formatTimestamp(schedule.lastRunAt) : undefined
											}
											render={
												<Link
													to="/tasks/schedules/$scheduleId"
													params={{ scheduleId: schedule.id }}
													onClick={onNavigate}
												/>
											}
										/>
									))}
								</ul>
							</div>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}

export function TasksSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
	const navigate = useNavigate();
	const { openPalette } = useShellActions();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const search = useRouterState({
		select: (state) => state.location.search as { source?: TasksSourceFilter },
	});
	const counts = useTasksSidebarCounts();
	const [compactSection, setCompactSection] = useState<TasksCompactSection>("now");

	const isSchedules =
		pathname === "/tasks/schedules" || pathname.startsWith("/tasks/schedules/");
	const isGoals =
		pathname === "/tasks/goals" ||
		pathname.startsWith("/tasks/goals/") ||
		pathname === "/goals" ||
		pathname.startsWith("/goals/");
	const isHistory = pathname === "/tasks/history" || pathname.startsWith("/tasks/history/");
	const isNow = !isSchedules && !isGoals && !isHistory;

	const scheduleId = selectedSegment(pathname, "/tasks/schedules/");
	const goalId =
		selectedSegment(pathname, "/tasks/goals/") ?? selectedSegment(pathname, "/goals/");

	const sourceFilter: TasksSourceFilter = search.source ?? "all";
	const setSource = (next: TasksSourceFilter) => {
		const target = isHistory ? "/tasks/history" : "/tasks";
		void navigate({
			to: target,
			search: (prev: Record<string, unknown>) => {
				const copy = { ...prev };
				if (next === "all") delete copy.source;
				else copy.source = next;
				return copy;
			},
		});
	};

	const createMenu = (
		<Menu>
			<MenuTrigger
				render={
					<IconButton
						size="sm"
						label={m.tasks_v2_create_menu()}
						disabled={disconnected}
						icon={<Plus aria-hidden="true" />}
					/>
				}
			/>
			<MenuContent align="end">
				<MenuItem
					icon={<CalendarClock aria-hidden="true" />}
					disabled={disconnected}
					onSelect={() => {
						onNavigate();
						void navigate({ to: "/tasks/schedules", search: { create: true } });
					}}
				>
					{m.tasks_v2_new_schedule()}
				</MenuItem>
				<MenuItem
					icon={<Target aria-hidden="true" />}
					disabled={disconnected}
					onSelect={() => {
						onNavigate();
						void navigate({ to: "/tasks/goals" });
					}}
				>
					{m.tasks_v2_start_goal()}
				</MenuItem>
			</MenuContent>
		</Menu>
	);

	if (compact) {
		return (
			<div className="flex min-h-0 flex-1 flex-col bg-background">
				<SidebarHeader
					title={m.tasks_v2_title()}
					actions={
						<>
							<IconButton
								size="sm"
								label={m.shell_search()}
								icon={<Search aria-hidden="true" />}
								onClick={openPalette}
							/>
							{createMenu}
						</>
					}
				>
					<SegmentedControl<TasksCompactSection>
						fullWidth
						size="md"
						aria-label={m.tasks_v2_title()}
						value={compactSection}
						onValueChange={setCompactSection}
						options={[
							{ value: "now", label: m.tasks_v2_nav_now() },
							{ value: "schedules", label: m.tasks_v2_nav_schedules() },
							{ value: "goals", label: m.tasks_v2_nav_goals() },
							{ value: "history", label: m.tasks_v2_nav_history() },
						]}
					/>
				</SidebarHeader>
				<div className="min-h-0 flex-1 overflow-y-auto">
					<TasksMobileList section={compactSection} onNavigate={onNavigate} />
				</div>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader title={m.tasks_v2_title()} actions={createMenu}>
				<nav aria-label={m.tasks_v2_title()}>
					<ul className="flex flex-col gap-0.5">
						<ListRow
							variant="nav"
							selected={isNow}
							leading={<Activity aria-hidden="true" />}
							title={m.tasks_v2_nav_now()}
							meta={counts.nowCount !== undefined ? String(counts.nowCount) : undefined}
							render={<Link to="/tasks" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isSchedules}
							leading={<CalendarClock aria-hidden="true" />}
							title={m.tasks_v2_nav_schedules()}
							meta={counts.schedulesCount !== undefined ? String(counts.schedulesCount) : undefined}
							render={<Link to="/tasks/schedules" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isGoals}
							leading={<Target aria-hidden="true" />}
							title={m.tasks_v2_nav_goals()}
							meta={counts.goalsCount !== undefined ? String(counts.goalsCount) : undefined}
							render={<Link to="/tasks/goals" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isHistory}
							leading={<History aria-hidden="true" />}
							title={m.tasks_v2_nav_history()}
							render={<Link to="/tasks/history" onClick={onNavigate} />}
						/>
					</ul>
				</nav>
			</SidebarHeader>

			<div className="min-h-0 flex-1 overflow-hidden border-t border-border">
				{isSchedules ? (
					<SchedulesSidebarList
						onNavigate={onNavigate}
						{...(scheduleId ? { selectedId: scheduleId } : {})}
					/>
				) : isGoals ? (
					<GoalsSidebar
						onNavigate={onNavigate}
						{...(goalId ? { selectedId: goalId } : {})}
					/>
				) : (
					<div className="px-3 py-3">
						<SectionLabel>{m.tasks_v2_source_label()}</SectionLabel>
						<div
							role="group"
							aria-label={m.tasks_v2_source_label()}
							className="mt-2 flex flex-wrap gap-1.5 touch:gap-2"
						>
							{(
								[
									{ value: "all", label: m.tasks_v2_source_all() },
									{ value: "chat", label: m.tasks_v2_source_chat() },
									{ value: "workspace", label: m.tasks_v2_source_workspace() },
									{ value: "goal", label: m.tasks_v2_source_goal() },
								] as const
							).map((option) => (
								<Chip
									key={option.value}
									selected={sourceFilter === option.value}
									onSelectedChange={() => setSource(option.value)}
								>
									{option.label}
								</Chip>
							))}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
