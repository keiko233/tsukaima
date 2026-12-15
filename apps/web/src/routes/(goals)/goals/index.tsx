import { createFileRoute } from "@tanstack/react-router";
import { GoalsIndexPage } from "../_modules/goals-page";

export const Route = createFileRoute("/(goals)/goals/")({
	component: GoalsIndexPage,
});
