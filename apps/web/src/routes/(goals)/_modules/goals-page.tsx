import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, Target } from "lucide-react";
import { useState } from "react";
import { Button } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";
import { DEFAULT_GOAL_CREATE_DRAFT, GoalCreateForm, type GoalCreateDraft } from "./goal-create-form";

export function GoalsIndexPage() {
	const navigate = useNavigate();
	const { mobile, showSidebar } = useShellNavigation();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<GoalCreateDraft>(DEFAULT_GOAL_CREATE_DRAFT);
	const [errorText, setErrorText] = useState<string | null>(null);

	const createGoal = useMutation(
		orpc.admin.goals.create.mutationOptions({
			onError: (err) => setErrorText(err.message),
			onSuccess: async (res) => {
				setErrorText(null);
				setDraft((current) => ({ ...current, objective: "", title: "" }));
				await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
				void navigate({ params: { goalId: res.goalId }, to: "/tasks/goals/$goalId" });
			},
		}),
	);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto p-6">
			<div className="mx-auto w-full max-w-2xl space-y-6">
				{mobile ? (
					<Button
						className="-ml-2 self-start"
						leadingIcon={<ArrowLeft aria-hidden="true" />}
						onClick={showSidebar}
						size="sm"
						variant="ghost"
					>
						{m.shell_nav_tasks()}
					</Button>
				) : null}
				<div className="space-y-1">
					<div className="flex items-center gap-2">
						<Target className="size-5 text-accent-ink" />
						<h1 className="text-lg font-semibold">{m.goals_title()}</h1>
					</div>
					<p className="text-xs text-muted-foreground">{m.goals_subtitle()}</p>
				</div>

				<GoalCreateForm
					draft={draft}
					errorText={errorText}
					isPending={createGoal.isPending}
					onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
					onSubmit={(input) => createGoal.mutate(input)}
				/>
			</div>
		</div>
	);
}
