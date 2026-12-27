import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Hand, OctagonAlert, Pause, Play, Square } from "lucide-react";
import { useState } from "react";
import { TERMINAL_GOAL_STATUSES, type GoalRecord } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { ConfirmDialog } from "../../_modules/ui/confirm-dialog";

export function GoalControls({ goal }: { goal: GoalRecord }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [pendingStop, setPendingStop] = useState<"stop" | "emergency" | null>(null);
	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
	};
	const onError = (error: unknown) => {
		toast.error(m.goals_action_failed(), { description: errorMessage(error) });
	};
	const pause = useMutation(orpc.admin.goals.pause.mutationOptions({ onError, onSuccess: refresh }));
	const resume = useMutation(
		orpc.admin.goals.resume.mutationOptions({ onError, onSuccess: refresh }),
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
	const takeover = useMutation(
		orpc.admin.goals.takeover.mutationOptions({ onError, onSuccess: refresh }),
	);

	if (TERMINAL_GOAL_STATUSES.has(goal.status)) return null;
	const pausedOrAttention = goal.status === "paused" || goal.status === "needs_attention";
	return (
		<div className="flex shrink-0 items-center gap-1">
			{pausedOrAttention ? (
				<Button
					type="button"
					size="xs"
					disabled={resume.isPending}
					onClick={() => resume.mutate({ goalId: goal.id })}
				>
					<Play className="size-3.5" />
					{m.goals_action_resume()}
				</Button>
			) : (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					disabled={pause.isPending}
					onClick={() => pause.mutate({ goalId: goal.id })}
				>
					<Pause className="size-3.5" />
					{m.goals_action_pause()}
				</Button>
			)}
			<Button
				type="button"
				variant="ghost"
				size="xs"
				disabled={takeover.isPending}
				onClick={() => takeover.mutate({ goalId: goal.id })}
			>
				<Hand className="size-3.5" />
				{m.goals_action_takeover()}
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				disabled={stop.isPending}
				onClick={() => setPendingStop("stop")}
			>
				<Square className="size-3.5" />
				{m.goals_action_stop()}
			</Button>
			<Button
				type="button"
				variant="danger"
				size="xs"
				disabled={stop.isPending}
				onClick={() => setPendingStop("emergency")}
			>
				<OctagonAlert className="size-3.5" />
				{m.goals_action_emergency_stop()}
			</Button>
			<ConfirmDialog
				open={pendingStop !== null}
				onOpenChange={(open) => {
					if (!open) setPendingStop(null);
				}}
				title={
					pendingStop === "emergency" ? m.goals_action_emergency_stop() : m.goals_action_stop()
				}
				description={
					pendingStop === "emergency"
						? m.goals_action_emergency_stop_confirm()
						: m.goals_action_stop_confirm()
				}
				actionLabel={
					pendingStop === "emergency" ? m.goals_action_emergency_stop() : m.goals_action_stop()
				}
				loading={stop.isPending}
				onConfirm={() => {
					if (pendingStop === null) return;
					stop.mutate({ emergency: pendingStop === "emergency", goalId: goal.id });
				}}
			/>
		</div>
	);
}
