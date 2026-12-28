"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Hand, OctagonAlert, Pause, Play, Smartphone, Square } from "lucide-react";
import { useRef, useState } from "react";
import { TERMINAL_GOAL_STATUSES, type GoalRecord } from "@tsukaima/contracts";
import { ConfirmDialog, type PageHeaderAction } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function useGoalHeaderActions(goal: GoalRecord): {
	readonly actions: PageHeaderAction[];
	readonly confirmDialog: React.ReactNode;
} {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [pendingStop, setPendingStop] = useState<"stop" | "emergency" | null>(null);
	const inFlightRef = useRef(false);

	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
	};
	const onError = (error: unknown) => {
		toast.error(m.goals_action_failed(), { description: errorMessage(error) });
	};

	const pause = useMutation(orpc.admin.goals.pause.mutationOptions({ onError, onSuccess: refresh }));
	const resume = useMutation(orpc.admin.goals.resume.mutationOptions({ onError, onSuccess: refresh }));
	const takeover = useMutation(
		orpc.admin.goals.takeover.mutationOptions({
			onError,
			onSuccess: async () => {
				toast.success(m.tasks_v2_goal_takeover_toast({ title: goal.title }));
				await refresh();
			},
		}),
	);
	const stop = useMutation(
		orpc.admin.goals.stop.mutationOptions({
			onError,
			onSuccess: async () => {
				setPendingStop(null);
				await refresh();
			},
		}),
	);

	const terminal = TERMINAL_GOAL_STATUSES.has(goal.status);
	const pausedOrAttention = goal.status === "paused" || goal.status === "needs_attention";

	const handlePause = () => {
		if (inFlightRef.current || pause.isPending) return;
		inFlightRef.current = true;
		void pause
			.mutateAsync({ goalId: goal.id })
			.then(() => {
				toast.show({
					title: m.tasks_v2_goal_pause_toast({ title: goal.title }),
					undo: async () => {
						await resume.mutateAsync({ goalId: goal.id });
					},
				});
			})
			.finally(() => {
				inFlightRef.current = false;
			});
	};

	const handleResume = () => {
		if (inFlightRef.current || resume.isPending) return;
		inFlightRef.current = true;
		void resume
			.mutateAsync({ goalId: goal.id })
			.then(() => {
				toast.show({
					title: m.tasks_v2_goal_resume_toast({ title: goal.title }),
					undo: async () => {
						await pause.mutateAsync({ goalId: goal.id });
					},
				});
			})
			.finally(() => {
				inFlightRef.current = false;
			});
	};

	const handleTakeover = () => {
		if (inFlightRef.current || takeover.isPending) return;
		inFlightRef.current = true;
		void takeover.mutateAsync({ goalId: goal.id }).finally(() => {
			inFlightRef.current = false;
		});
	};

	const actions: PageHeaderAction[] = terminal
		? []
		: [
				pausedOrAttention
					? {
							id: "resume",
							label: m.goals_action_resume(),
							icon: <Play aria-hidden="true" />,
							disabled: disconnected || resume.isPending,
							onSelect: handleResume,
						}
					: {
							id: "pause",
							label: m.goals_action_pause(),
							icon: <Pause aria-hidden="true" />,
							disabled: disconnected || pause.isPending,
							onSelect: handlePause,
						},
				{
					id: "takeover",
					label: m.goals_action_takeover(),
					icon: <Hand aria-hidden="true" />,
					disabled: disconnected || takeover.isPending,
					onSelect: handleTakeover,
				},
				{
					id: "emergency-stop",
					label: m.goals_action_emergency_stop(),
					icon: <OctagonAlert aria-hidden="true" />,
					destructive: true,
					disabled: disconnected || stop.isPending,
					onSelect: () => setPendingStop("emergency"),
				},
				...(goal.adapterKind === "device"
					? [
							{
								id: "open-device",
								label: m.tasks_v2_goal_open_device(),
								icon: <Smartphone aria-hidden="true" />,
								overflow: true,
								render: <Link to="/plugins/$pluginId" params={{ pluginId: "device-control" }} />,
							},
						]
					: []),
				{
					id: "stop",
					label: m.goals_action_stop(),
					icon: <Square aria-hidden="true" />,
					destructive: true,
					overflow: true,
					disabled: disconnected || stop.isPending,
					onSelect: () => setPendingStop("stop"),
				},
			];

	const confirmDialog = (
		<ConfirmDialog
			open={pendingStop !== null}
			onOpenChange={(open) => {
				if (!open) setPendingStop(null);
			}}
			title={
				pendingStop === "emergency"
					? m.tasks_v2_goal_emergency_title({ title: goal.title })
					: m.tasks_v2_goal_stop_title({ title: goal.title })
			}
			description={
				pendingStop === "emergency"
					? m.goals_action_emergency_stop_confirm()
					: m.goals_action_stop_confirm()
			}
			confirmLabel={
				pendingStop === "emergency" ? m.goals_action_emergency_stop() : m.goals_action_stop()
			}
			confirmDisabled={disconnected}
			loading={stop.isPending}
			onConfirm={async () => {
				if (pendingStop === null || inFlightRef.current || stop.isPending) return;
				inFlightRef.current = true;
				try {
					await stop.mutateAsync({ emergency: pendingStop === "emergency", goalId: goal.id });
				} finally {
					inFlightRef.current = false;
				}
			}}
		/>
	);

	return { actions, confirmDialog };
}
