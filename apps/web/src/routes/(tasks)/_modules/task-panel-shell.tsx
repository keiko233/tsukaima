"use client";

import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect } from "react";
import { Drawer, IconButton } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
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
	const wide = useMediaQuery("(min-width: 1200px)");
	const compact = useMediaQuery("(max-width: 767px)");
	const open = Boolean(taskId);

	const detailQuery = useQuery({
		...orpc.admin.tasks.get.queryOptions({ input: { taskId: taskId ?? "" } }),
		enabled: open,
	});
	const title = detailQuery.data?.toolName ?? m.tasks_v2_panel_title();

	useEffect(() => {
		if (!wide || !open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, open, wide]);

	if (!taskId) return null;

	const body = <TaskPanel taskId={taskId} {...(onRetried ? { onRetried } : {})} />;

	if (wide) {
		return (
			<aside
				aria-label={title}
				className="flex h-full min-h-0 w-inspector shrink-0 flex-col border-l border-border bg-sidebar"
			>
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{title}</h2>
					<IconButton
						size="sm"
						label={m.tasks_v2_close_panel()}
						icon={<X aria-hidden="true" />}
						onClick={onClose}
					/>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
			</aside>
		);
	}

	return (
		<Drawer
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
			side={compact ? "bottom" : "right"}
			title={title}
		>
			{body}
		</Drawer>
	);
}
