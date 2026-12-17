import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Hand, OctagonAlert, Pause, Play, Square } from "lucide-react";
import { TERMINAL_GOAL_STATUSES, type GoalRecord } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";

export function GoalControls({ goal }: { goal: GoalRecord }) {
	const queryClient = useQueryClient();
	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
	};
	const pause = useMutation(orpc.admin.goals.pause.mutationOptions({ onSuccess: refresh }));
	const resume = useMutation(orpc.admin.goals.resume.mutationOptions({ onSuccess: refresh }));
	const stop = useMutation(orpc.admin.goals.stop.mutationOptions({ onSuccess: refresh }));
	const takeover = useMutation(orpc.admin.goals.takeover.mutationOptions({ onSuccess: refresh }));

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
				onClick={() => stop.mutate({ emergency: false, goalId: goal.id })}
			>
				<Square className="size-3.5" />
				{m.goals_action_stop()}
			</Button>
			<Button
				type="button"
				variant="danger"
				size="xs"
				disabled={stop.isPending}
				onClick={() => stop.mutate({ emergency: true, goalId: goal.id })}
			>
				<OctagonAlert className="size-3.5" />
				{m.goals_action_emergency_stop()}
			</Button>
		</div>
	);
}
