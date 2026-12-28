"use client";

import { useNavigate } from "@tanstack/react-router";
import { Plus, Target } from "lucide-react";
import { useState } from "react";
import { Button, EmptyState, PageHeader } from "@tsukaima/ui";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { MobileGoalsList } from "../../(tasks)/_modules/tasks-mobile-list";
import { GoalCreateDialog } from "./goal-create-dialog";

export function GoalsIndexPage() {
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const [createOpen, setCreateOpen] = useState(false);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
			<PageHeader
				title={m.tasks_v2_nav_goals()}
				actions={[
					{
						id: "start-goal",
						label: m.tasks_v2_start_goal(),
						icon: <Plus aria-hidden="true" />,
						primary: true,
						disabled: disconnected,
						onSelect: () => setCreateOpen(true),
					},
				]}
				{...(compact
					? {
							back: {
								label: m.shell_nav_tasks(),
								onBack: () => void navigate({ to: "/tasks" }),
							},
						}
					: {})}
			/>

			{compact ? (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<MobileGoalsList onNavigate={() => {}} />
				</div>
			) : (
				<div className="grid min-h-0 flex-1 place-items-center p-6">
					<EmptyState
						icon={<Target aria-hidden="true" />}
						title={m.tasks_v2_goal_empty_select_title()}
						description={m.tasks_v2_goal_empty_select_desc()}
						action={
							<Button
								variant="primary"
								disabled={disconnected}
								leadingIcon={<Plus aria-hidden="true" />}
								onClick={() => setCreateOpen(true)}
							>
								{m.tasks_v2_start_goal()}
							</Button>
						}
					/>
				</div>
			)}

			<GoalCreateDialog open={createOpen} onOpenChange={setCreateOpen} />
		</div>
	);
}
