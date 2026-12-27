import { createFileRoute } from "@tanstack/react-router";
import { GoalsIndexPage } from "../../(goals)/_modules/goals-page";

export const Route = createFileRoute("/(tasks)/tasks/goals/")({
	component: GoalsIndexPage,
});
