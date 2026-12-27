import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { History } from "lucide-react";
import { EmptyState, ErrorState, ListRow, PageHeader, StatusIcon } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { agentTaskDriverLabel } from "@/lib/agent-task-display";
import { statusFromAgentTask } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import { useShellNavigation } from "../../_modules/shell/shell-navigation";

function TasksHistoryRoute() {
	const { mobile, showSidebar } = useShellNavigation();
	const query = useQuery(
		orpc.admin.tasks.list.queryOptions({
			input: {
				limit: 100,
				statuses: ["completed", "failed", "timed_out", "cancelled"],
			},
		}),
	);

	const tasks = query.data?.tasks ?? [];

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader
				title={m.shell_tasks_history()}
				{...(mobile ? { back: { label: m.shell_nav_tasks(), onBack: showSidebar } } : {})}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto">
				{query.isPending ? (
					<div className="p-6 text-sm text-muted-foreground">{m.shell_loading()}</div>
				) : query.isError ? (
					<ErrorState
						variant="block"
						title={query.error.message}
						onRetry={() => void query.refetch()}
					/>
				) : tasks.length === 0 ? (
					<div className="grid h-full place-items-center">
						<EmptyState icon={<History />} title={m.shell_tasks_history_empty()} />
					</div>
				) : (
					<ul className="flex flex-col">
						{tasks.map((task) => {
							const presentation = statusFromAgentTask(task.status);
							return (
								<ListRow
									key={task.id}
									variant="page"
									leading={<StatusIcon state={presentation.state} />}
									title={task.toolName}
									description={agentTaskDriverLabel(task.driver)}
									meta={formatTimestamp(new Date(task.completedAtMs ?? task.createdAtMs).toISOString())}
									render={<Link to="/tasks" search={{ taskId: task.id }} />}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(tasks)/tasks/history")({
	component: TasksHistoryRoute,
});
