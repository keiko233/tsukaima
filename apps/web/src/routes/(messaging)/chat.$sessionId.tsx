import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { ChatPage } from "./_modules/chat-page";

export const Route = createFileRoute("/(messaging)/chat/$sessionId")({
	component: ChatSessionRoute,
});

function ChatSessionRoute() {
	const { sessionId } = Route.useParams();
	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const isGoal = session.data?.chat.kind === "goal";
	const goals = useQuery({
		...orpc.admin.goals.list.queryOptions({ input: { limit: 1, sessionId } }),
		enabled: isGoal,
	});

	// Goal sessions are driven from /goals; the chat inspector (context, commands, triggers…)
	// does not apply to them, so old /chat links hand over to the goal page instead.
	if (isGoal) {
		const goal = goals.data?.[0];
		if (goal !== undefined) {
			return <Navigate params={{ goalId: goal.id }} replace to="/tasks/goals/$goalId" />;
		}
		if (goals.isPending) {
			return (
				<div className="grid h-full place-items-center text-xs text-muted-foreground">
					{m.loading()}
				</div>
			);
		}
		return <Navigate replace to="/tasks/goals" />;
	}
	return <ChatPage sessionId={sessionId} />;
}
