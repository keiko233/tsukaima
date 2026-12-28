"use client";

import { useQuery } from "@tanstack/react-query";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { DetailPanelShell } from "../../_modules/shell/detail-panel-shell";
import { TaskPanel } from "./task-panel";

/**
 * B7 + T7: Opens the task panel whenever `taskId` is set at every viewport width
 * (even if previously collapsed): docked aside on wide, right Drawer on medium,
 * bottom sheet Drawer on compact. Title is the task's name with an `x` close button
 * that clears `taskId`.
 */
export function TaskPanelShell({
	taskId,
	onClose,
	onRetried,
}: {
	readonly taskId: string | undefined;
	readonly onClose: () => void;
	readonly onRetried?: (newTaskId: string) => void;
}) {
	const open = Boolean(taskId);

	const detailQuery = useQuery({
		...orpc.admin.tasks.get.queryOptions({ input: { taskId: taskId ?? "" } }),
		enabled: open,
	});
	const title = detailQuery.data?.toolName ?? m.tasks_v2_panel_title();

	if (!taskId) return null;

	return (
		<DetailPanelShell
			open={open}
			title={title}
			closeLabel={m.tasks_v2_close_panel()}
			onClose={onClose}
		>
			<TaskPanel taskId={taskId} {...(onRetried ? { onRetried } : {})} />
		</DetailPanelShell>
	);
}
