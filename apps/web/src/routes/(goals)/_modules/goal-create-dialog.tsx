"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Dialog, DialogContent, useUnsavedChanges, useUnsavedGuard } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	DEFAULT_GOAL_CREATE_DRAFT,
	GoalCreateForm,
	type GoalCreateDraft,
} from "./goal-create-form";

export function GoalCreateDialog({
	open,
	onOpenChange,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const unsavedGuard = useUnsavedGuard();
	const [draft, setDraft] = useState<GoalCreateDraft>(DEFAULT_GOAL_CREATE_DRAFT);
	const [errorText, setErrorText] = useState<string | null>(null);

	const dirty =
		open &&
		(draft.objective.trim().length > 0 ||
			draft.title.trim().length > 0 ||
			draft.targetId.trim().length > 0 ||
			draft.notebook.trim().length > 0);

	useUnsavedChanges({
		dirty,
		name: m.tasks_v2_goal_create_title(),
		count: dirty ? 1 : 0,
		save: async () => false,
		discard: () => {
			setDraft(DEFAULT_GOAL_CREATE_DRAFT);
			setErrorText(null);
		},
	});

	const createGoal = useMutation(
		orpc.admin.goals.create.mutationOptions({
			onError: (err) => setErrorText(err.message),
			onSuccess: async (res) => {
				setErrorText(null);
				setDraft(DEFAULT_GOAL_CREATE_DRAFT);
				onOpenChange(false);
				await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
				void navigate({ params: { goalId: res.goalId }, to: "/tasks/goals/$goalId" });
			},
		}),
	);

	const handleOpenChange = (next: boolean) => {
		if (!next && dirty) {
			unsavedGuard.run(() => {
				setDraft(DEFAULT_GOAL_CREATE_DRAFT);
				setErrorText(null);
				onOpenChange(false);
			});
			return;
		}
		if (!next) {
			setDraft(DEFAULT_GOAL_CREATE_DRAFT);
			setErrorText(null);
		}
		onOpenChange(next);
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent
				title={m.tasks_v2_goal_create_title()}
				size="lg"
				dismissible={!createGoal.isPending}
			>
				<GoalCreateForm
					draft={draft}
					errorText={errorText}
					isPending={createGoal.isPending}
					disabled={disconnected}
					onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
					onSubmit={(input) => createGoal.mutate(input)}
				/>
			</DialogContent>
		</Dialog>
	);
}
