"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { GoalEvent, InboxGoalItem } from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	Field,
	KeyValue,
	RunLedger,
	Textarea,
	type LedgerStep,
	type PageHeaderAction,
	type StatusKey,
} from "@tsukaima/ui";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell, InboxShortcutHints } from "./inbox-detail-shared";
import type { InboxDetailActionHandlers } from "./inbox-detail-task";
import { clearTextDraft, getTextDraft, setTextDraft } from "./inbox-draft-store";
import {
	formatInboxDuration,
	formatInboxTime,
	goalEventLabel,
	inboxContextLabel,
	inboxItemTitle,
	resolveGoalLead,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

function goalEventState(event: GoalEvent): StatusKey {
	switch (event.eventType) {
		case "completed":
			return "ok";
		case "failed":
		case "budget_exhausted":
			return "bad";
		case "cancelled":
			return "off";
		case "pause_requested":
			return "pause";
		case "needs_attention":
		case "waiting":
		case "observation_requested":
			return "wait";
		case "step":
			return event.payload.ok === false ? "bad" : "ok";
		default:
			return "ok";
	}
}

function goalEventTitle(event: GoalEvent): string {
	const summary = event.payload.summary;
	if (typeof summary === "string" && summary.trim().length > 0) return summary.trim();
	const reason = event.payload.reason;
	if (typeof reason === "string" && reason.trim().length > 0) return reason.trim();
	const message = event.payload.message;
	if (typeof message === "string" && message.trim().length > 0) return message.trim();
	return goalEventLabel(event.eventType);
}

export function InboxDetailGoal({
	focusHeadingToken,
	item,
	kindFilter,
	nowMs,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxGoalItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const draftKey = `goal-guidance:${item.id}`;
	const itemId = item.id;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const [guidance, setGuidance] = useState(() => getTextDraft(draftKey));
	const [stopOpen, setStopOpen] = useState(false);

	useEffect(() => {
		setGuidance(getTextDraft(draftKey));
	}, [draftKey]);

	const eventsQuery = useQuery(
		orpc.admin.goals.events.queryOptions({
			input: { goalId: item.goal.id, limit: 8, tail: true },
		}),
	);

	const resumeGoal = useMutation(
		orpc.admin.goals.resume.mutationOptions({
			onError: (error) => {
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_resume_goal() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async () => {
				toast.success(m.inbox_toast_goal_resumed(), {
					action: {
						label: m.inbox_action_pause(),
						onSelect: async () => {
							try {
								await pauseGoal.mutateAsync({ goalId: item.goal.id });
							} catch (error) {
								toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_pause() }), {
									description: errorMessage(error),
								});
							}
						},
					},
				});
				clearTextDraft(draftKey);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const pauseGoal = useMutation(
		orpc.admin.goals.pause.mutationOptions({
			onSuccess: async () => {
				await invalidateInbox();
			},
		}),
	);

	const stopGoal = useMutation(
		orpc.admin.goals.stop.mutationOptions({
			onError: (error) => {
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_stop_goal() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async () => {
				toast.success(m.inbox_toast_goal_stopped());
				if (mountedRef.current) setStopOpen(false);
				clearTextDraft(draftKey);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const sendGuidance = useMutation(
		orpc.admin.goals.send.mutationOptions({
			onError: (error) => {
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_send_guidance() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async () => {
				toast.success(m.inbox_toast_guidance_sent());
				if (mountedRef.current) setGuidance("");
				clearTextDraft(draftKey);
				if (mountedRef.current) await eventsQuery.refetch();
			},
		}),
	);

	const handleResume = () => {
		if (disconnected || resumeGoal.isPending) return;
		resumeGoal.mutate({ goalId: item.goal.id });
	};

	const handleStopRequest = () => {
		if (disconnected || stopGoal.isPending) return;
		setStopOpen(true);
	};

	useEffect(() => {
		if (!registerHandlers) return;
		registerHandlers({
			onAllow: handleResume,
			onDeny: handleStopRequest,
		});
	});

	const lead = resolveGoalLead(item.goal);
	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));
	const contextText = inboxContextLabel(item.context);
	const headerActions: PageHeaderAction[] = [
		{
			id: "open-goal",
			label: m.inbox_open_goal(),
			icon: <ArrowUpRight aria-hidden="true" />,
			render: <Link to="/tasks/goals/$goalId" params={{ goalId: item.goal.id }} />,
		},
	];

	const ledgerSteps: LedgerStep[] = useMemo(() => {
		return (eventsQuery.data ?? []).map((event) => ({
			id: event.id,
			state: goalEventState(event),
			title: goalEventTitle(event),
			meta: formatInboxTime(event.createdAt, nowMs, locale),
		}));
	}, [eventsQuery.data, locale, nowMs]);

	return (
		<InboxDetailShell
			title={inboxItemTitle(item)}
			meta={[
				...(contextText ? [contextText] : []),
				m.inbox_waiting({ duration: waitDuration }),
			]}
			actions={headerActions}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			<div className="flex flex-col gap-2">
				<p className="text-lg font-semibold wrap-anywhere text-ink">{lead}</p>
				<p className="text-base wrap-anywhere text-ink-soft">{item.goal.objective}</p>
			</div>

			{item.goal.checklist.length > 0 ? (
				<section className="flex flex-col gap-2">
					<h2 className="text-sm font-semibold text-ink">{m.inbox_goal_checklist_title()}</h2>
					<KeyValue
						items={item.goal.checklist.map((entry) => ({
							id: entry.id,
							label: entry.label,
							value: entry.done ? m.inbox_goal_checklist_done() : m.inbox_goal_checklist_todo(),
						}))}
					/>
				</section>
			) : null}

			{ledgerSteps.length > 0 ? (
				<section className="flex flex-col gap-3 border-t border-border pt-5">
					<h2 className="text-sm font-semibold text-ink">{m.inbox_goal_steps_heading()}</h2>
					<RunLedger steps={ledgerSteps} label={m.inbox_goal_events_label()} />
				</section>
			) : null}

			<div className="flex flex-col gap-2">
				<Field label={m.inbox_goal_guidance_label()}>
					<Textarea
						value={guidance}
						onValueChange={(next) => {
							setGuidance(next);
							setTextDraft(draftKey, next);
						}}
						placeholder={m.inbox_goal_guidance_placeholder()}
						disabled={sendGuidance.isPending}
					/>
				</Field>
				<div>
					<Button
						variant="secondary"
						size="md"
						loading={sendGuidance.isPending}
						disabled={disconnected || sendGuidance.isPending || guidance.trim().length === 0}
						onClick={() => {
							const text = guidance.trim();
							if (text.length === 0) return;
							sendGuidance.mutate({
								goalId: item.goal.id,
								message: text,
								mode: "steer",
							});
						}}
					>
						{m.inbox_action_send_guidance()}
					</Button>
				</div>
			</div>

			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="primary"
					size="lg"
					className="max-md:h-11 max-md:w-full"
					loading={resumeGoal.isPending}
					disabled={disconnected || resumeGoal.isPending}
					onClick={handleResume}
				>
					{m.inbox_action_resume_goal()}
				</Button>
				<Button
					variant="danger"
					size="lg"
					className="max-md:h-11 max-md:w-full"
					disabled={disconnected || stopGoal.isPending}
					onClick={handleStopRequest}
				>
					{m.inbox_action_stop_goal()}
				</Button>
				<InboxShortcutHints
					showAllow
					showDeny
					allowLabel={m.inbox_hint_resume()}
					denyLabel={m.inbox_hint_stop()}
				/>
			</div>

			<ConfirmDialog
				open={stopOpen}
				onOpenChange={setStopOpen}
				title={m.inbox_confirm_stop_goal_title({ title: item.goal.title })}
				description={m.inbox_confirm_stop_goal_body()}
				confirmLabel={m.inbox_action_stop_goal()}
				confirmDisabled={disconnected}
				tone="danger"
				loading={stopGoal.isPending}
				onConfirm={async () => {
					await stopGoal.mutateAsync({ goalId: item.goal.id });
				}}
			/>
		</InboxDetailShell>
	);
}
