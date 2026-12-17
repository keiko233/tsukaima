import { createFileRoute } from "@tanstack/react-router";
import { GoalDetailPage } from "../_modules/goal-detail-page";

export const Route = createFileRoute("/(goals)/goals/$goalId")({
	component: GoalDetailPage,
});
