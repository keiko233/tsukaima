"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CalendarClock, MoreHorizontal, Pause, Play, Trash2 } from "lucide-react";
import { useState } from "react";
import type { AgentLinkStatus, PolicyRevision, ScheduleSummary } from "@tsukaima/contracts";
import {
	ConfirmDialog,
	ErrorState,
	IconButton,
	Menu,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	SectionLabel,
	Skeleton,
	StatusBadge,
	Tag,
	TextLink,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { runtimeUrl } from "@/lib/runtime-url";
import { statusFromAgentLink, statusFromSchedule } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../../_modules/lib/format";
import { diffPolicies } from "../../../_modules/policy/field-catalog";

function formatShortValue(value: unknown): string {
	if (value === undefined || value === null) return "—";
	if (typeof value === "boolean") return value ? "on" : "off";
	if (Array.isArray(value)) return value.join(", ") || "—";
	return String(value);
}

function revisionDiffSummary(
	current: PolicyRevision,
	previous: PolicyRevision | undefined,
): string {
	if (!previous) return m.chats_related_diff_initial();
	const diffs = diffPolicies(previous.policy, current.policy);
	if (diffs.length === 0) return m.chats_related_diff_initial();
	return diffs
		.slice(0, 3)
		.map((field) => field.label())
		.join("、");
}

export function RelatedTab({ sessionId }: { readonly sessionId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [cancelTarget, setCancelTarget] = useState<ScheduleSummary | null>(null);

	const schedules = useQuery(orpc.admin.schedules.list.queryOptions({ input: { sessionId } }));
	const tasks = useQuery(
		orpc.admin.tasks.list.queryOptions({ input: { sessionId, includeLinkedAgents: true } }),
	);
	const media = useQuery(
		orpc.admin.media.list.queryOptions({ input: { conversationId: sessionId, limit: 100 } }),
	);
	const memories = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { conversationId: sessionId, status: "active" },
		}),
	);
	const history = useQuery(
		orpc.admin.policies.history.queryOptions({
			input: { conversationId: sessionId, scope: "conversation" },
		}),
	);

	const pauseSchedule = useMutation(orpc.admin.schedules.pause.mutationOptions());
	const resumeSchedule = useMutation(orpc.admin.schedules.resume.mutationOptions());
	const cancelSchedule = useMutation(
		orpc.admin.schedules.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (_data, variables) => {
				const title = cancelTarget?.title ?? variables.scheduleId;
				setCancelTarget(null);
				toast.success(m.chats_related_schedule_cancelled({ title }));
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
			},
		}),
	);

	const toggleSchedule = async (item: ScheduleSummary) => {
		const isPaused = item.status === "paused";
		try {
			if (isPaused) {
				await resumeSchedule.mutateAsync({ scheduleId: item.id });
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
				toast.success(m.chats_related_schedule_resumed({ title: item.title }), {
					undo: async () => {
						await pauseSchedule.mutateAsync({ scheduleId: item.id });
						await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
					},
				});
			} else {
				await pauseSchedule.mutateAsync({ scheduleId: item.id });
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
				toast.success(m.chats_related_schedule_paused({ title: item.title }), {
					undo: async () => {
						await resumeSchedule.mutateAsync({ scheduleId: item.id });
						await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
					},
				});
			}
		} catch (error) {
			toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) });
		}
	};

	const scheduleItems = schedules.data?.schedules ?? [];
	const linkedAgents = tasks.data?.linkedAgents ?? [];
	const mediaItems = media.data?.items ?? [];
	const mediaCountLabel = media.data?.nextCursor ? "100+" : String(mediaItems.length);
	const memoryItems = (memories.data ?? []).slice(0, 3);
	const revisions = history.data ?? [];

	return (
		<div className="divide-y divide-border p-4">
			<section className="space-y-2 pb-4">
				<div className="flex items-center justify-between">
					<SectionLabel count={scheduleItems.length} className="px-0 pt-0">
						{m.chats_related_schedules()}
					</SectionLabel>
					{scheduleItems.length > 0 ? (
						<TextLink render={<Link search={{ sessionId }} to="/tasks" />}>
							{m.chats_related_view_all()}
						</TextLink>
					) : null}
				</div>
				{schedules.isPending ? (
					<Skeleton variant="text" count={2} />
				) : schedules.isError ? (
					<ErrorState
						variant="row"
						title={schedules.error.message}
						onRetry={() => void schedules.refetch()}
					/>
				) : scheduleItems.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.chats_related_schedules_empty()}</p>
				) : (
					<ul className="space-y-1">
						{scheduleItems.map((item) => {
							const status = statusFromSchedule(item.status);
							return (
								<li
									key={item.id}
									className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
								>
									<Link
										params={{ scheduleId: item.id }}
										to="/tasks/schedules/$scheduleId"
										className="flex min-w-0 flex-1 items-center gap-2 text-sm text-ink"
									>
										<CalendarClock aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate">{item.title}</span>
										<StatusBadge state={status.state} label={status.label} />
									</Link>
									<Menu>
										<MenuTrigger
											render={
												<IconButton
													size="sm"
													label={item.title}
													icon={<MoreHorizontal aria-hidden="true" />}
												/>
											}
										/>
										<MenuContent align="end" title={item.title}>
											{item.status === "active" || item.status === "paused" ? (
												<MenuItem
													disabled={disconnected}
													icon={item.status === "paused" ? <Play /> : <Pause />}
													onSelect={() => void toggleSchedule(item)}
												>
													{item.status === "paused"
														? m.chats_related_schedule_resume()
														: m.chats_related_schedule_pause()}
												</MenuItem>
											) : null}
											<MenuSeparator />
											<MenuItem
												destructive
												disabled={disconnected}
												icon={<Trash2 />}
												onSelect={() => setCancelTarget(item)}
											>
												{m.chats_related_schedule_cancel()}
											</MenuItem>
										</MenuContent>
									</Menu>
								</li>
							);
						})}
					</ul>
				)}
			</section>

			{linkedAgents.length > 0 ? (
				<section className="space-y-2 py-4">
					<SectionLabel count={linkedAgents.length} className="px-0 pt-0">
						{m.chats_related_spawned()}
					</SectionLabel>
					<ul className="space-y-1">
						{linkedAgents.map((agent) => {
							const status = statusFromAgentLink(agent.status as AgentLinkStatus);
							return (
								<li key={agent.id}>
									<Link
										params={{ sessionId: agent.sessionId }}
										to="/chat/$sessionId"
										className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-hover"
									>
										<span className="min-w-0 flex-1 truncate text-ink">{agent.title}</span>
										<StatusBadge state={status.state} label={status.label} />
									</Link>
								</li>
							);
						})}
					</ul>
				</section>
			) : null}

			<section className="space-y-2 py-4">
				<SectionLabel count={mediaCountLabel} className="px-0 pt-0">
					{m.chats_related_media()}
				</SectionLabel>
				{media.isPending ? (
					<Skeleton variant="tiles" count={3} />
				) : media.isError ? (
					<ErrorState
						variant="row"
						title={media.error.message}
						onRetry={() => void media.refetch()}
					/>
				) : mediaItems.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.chats_related_media_empty()}</p>
				) : (
					<div className="space-y-2">
						<p className="text-xs text-muted-foreground">
							{m.chats_related_media_count({ count: mediaCountLabel })}
						</p>
						<div className="grid grid-cols-3 gap-1.5">
							{mediaItems.slice(0, 6).map((item) => (
								<a
									key={item.id}
									href={runtimeUrl(`/media/${encodeURIComponent(item.id)}`)}
									target="_blank"
									rel="noopener noreferrer"
									className="aspect-square overflow-hidden rounded-lg border border-border bg-sunk"
								>
									<img
										src={runtimeUrl(`/media/${encodeURIComponent(item.id)}`)}
										alt={item.kind}
										loading="lazy"
										className="size-full object-cover"
									/>
								</a>
							))}
						</div>
					</div>
				)}
			</section>

			<section className="space-y-2 py-4">
				<div className="flex items-center justify-between">
					<SectionLabel count={memories.data?.length ?? 0} className="px-0 pt-0">
						{m.chats_related_memories()}
					</SectionLabel>
					{memoryItems.length > 0 ? (
						<TextLink render={<Link to="/library/memories" />}>
							{m.chats_related_view_all()}
						</TextLink>
					) : null}
				</div>
				{memories.isPending ? (
					<Skeleton variant="text" count={2} />
				) : memories.isError ? (
					<ErrorState
						variant="row"
						title={memories.error.message}
						onRetry={() => void memories.refetch()}
					/>
				) : memoryItems.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.chats_related_memories_empty()}</p>
				) : (
					<ul className="space-y-1.5">
						{memoryItems.map((memory) => (
							<li key={memory.id} className="rounded-lg bg-sunk px-2.5 py-2 text-xs text-ink-soft">
								<p className="line-clamp-2">{memory.summary}</p>
								<span className="mt-1 inline-block text-muted-foreground">
									{formatShortValue(memory.scope)}
								</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section className="space-y-2 pt-4">
				<h3 className="text-xs font-medium text-muted-foreground">
					{m.chats_related_policy_history()}
				</h3>
				{history.isPending ? (
					<Skeleton variant="text" count={2} />
				) : history.isError ? (
					<ErrorState
						variant="row"
						title={history.error.message}
						onRetry={() => void history.refetch()}
					/>
				) : revisions.length === 0 ? (
					<p className="text-xs text-muted-foreground">{m.policy_history_empty()}</p>
				) : (
					<ul className="space-y-1.5">
						{revisions.map((revision, index) => (
							<li
								key={revision.id}
								className="rounded-lg border border-border bg-card px-2.5 py-2 text-xs"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="font-medium text-ink">
										{m.chats_related_revision_title({ version: revisions.length - index })}
									</span>
									<span className="flex items-center gap-1.5">
										{revision.isActive ? <Tag>{m.policy_revision_active()}</Tag> : null}
										<span className="text-muted-foreground tabular-nums">
											{formatTimestamp(revision.createdAt)}
										</span>
									</span>
								</div>
								<p className="mt-1 text-muted-foreground">
									{revisionDiffSummary(revision, revisions[index + 1])}
								</p>
							</li>
						))}
					</ul>
				)}
			</section>

			<ConfirmDialog
				open={cancelTarget !== null}
				onOpenChange={(open) => {
					if (!open && !cancelSchedule.isPending) setCancelTarget(null);
				}}
				title={m.chats_related_schedule_cancel()}
				description={m.tasks_cancel_confirm()}
				confirmLabel={m.chats_related_schedule_cancel()}
				loading={cancelSchedule.isPending}
				confirmDisabled={disconnected}
				onConfirm={() => {
					if (cancelTarget === null) return;
					cancelSchedule.mutate({ confirm: true, scheduleId: cancelTarget.id });
				}}
			/>
		</div>
	);
}
