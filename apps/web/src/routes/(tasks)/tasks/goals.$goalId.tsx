import { createFileRoute } from "@tanstack/react-router";
import { GoalDetailPage } from "../../(goals)/_modules/goal-detail-page";

export const Route = createFileRoute("/(tasks)/tasks/goals/$goalId")({
	component: GoalDetailPage,
});
