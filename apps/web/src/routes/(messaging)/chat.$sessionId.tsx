import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { Spinner } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { ChatsView } from "./_modules/chats-view";

export const Route = createFileRoute("/(messaging)/chat/$sessionId")({
	component: ChatSessionRoute,
});

function ChatSessionRoute() {
	const { sessionId } = Route.useParams();
	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const kind = session.data?.chat.kind;
	const isGoal = kind === "goal";
	const goals = useQuery({
		...orpc.admin.goals.list.queryOptions({ input: { limit: 1, sessionId } }),
		enabled: isGoal,
	});

	if (kind === "workspace") {
		return <Navigate params={{ sessionId }} replace to="/workspace/$sessionId" />;
	}
	if (isGoal) {
		const goal = goals.data?.[0];
		if (goal !== undefined) {
			return <Navigate params={{ goalId: goal.id }} replace to="/tasks/goals/$goalId" />;
		}
		if (goals.isPending) {
			return (
				<div className="grid h-full place-items-center">
					<Spinner label={m.loading()} showLabel />
				</div>
			);
		}
		return <Navigate replace to="/tasks/goals" />;
	}
	return <ChatsView sessionId={sessionId} />;
}
