"use client";

import { useMutation } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { AgentTaskSummary } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { agentTaskInputKindLabel, parseTaskInputValue } from "@/lib/agent-task-display";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";

export function TaskInputCard({
	compact = false,
	onSubmitted,
	task,
}: {
	readonly compact?: boolean;
	readonly onSubmitted: () => Promise<void>;
	readonly task: Pick<AgentTaskSummary, "id" | "inputRequest">;
}) {
	const toast = useToast();
	const [draft, setDraft] = useState("");
	const inputRequest = task.inputRequest;
	const supply = useMutation(
		orpc.admin.tasks.supplyInput.mutationOptions({
			onError: (error) =>
				toast.error(m.agent_tasks_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (_record, vars) => {
				toast.success(
					vars.approved === false ? m.agent_tasks_input_declined() : m.agent_tasks_input_sent(),
				);
				setDraft("");
				await onSubmitted();
			},
		}),
	);
	if (inputRequest === null) return null;

	const send = (approved: boolean) => {
		if (!approved) {
			supply.mutate({ approved: false, taskId: task.id });
			return;
		}
		const parsed = parseTaskInputValue(draft);
		if (!parsed.ok) {
			toast.error(m.agent_tasks_input_invalid_json());
			return;
		}
		if (inputRequest.kind === "input" && parsed.value === undefined) {
			toast.error(m.agent_tasks_input_required_hint());
			return;
		}
		supply.mutate({
			approved: true,
			...(parsed.value === undefined ? {} : { input: parsed.value }),
			taskId: task.id,
		});
	};

	return (
		<div
			className={cn(
				"border border-amber-500/35 bg-amber-500/5",
				compact ? "mt-1.5 rounded-md p-2 text-[11px]" : "rounded-xl p-3 text-[12px]",
			)}
		>
			<div className="flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
				<TriangleAlert aria-hidden="true" className={compact ? "size-3 shrink-0" : "size-3.5"} />
				<span>{agentTaskInputKindLabel(inputRequest.kind)}</span>
			</div>
			<p className="mt-1 whitespace-pre-wrap text-ink">{inputRequest.prompt}</p>
			<div className={cn("flex flex-wrap items-center", compact ? "mt-1.5 gap-1.5" : "mt-2 gap-2")}>
				<input
					type="text"
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
					placeholder={m.agent_tasks_input_placeholder()}
					className={cn(
						"flex-1 rounded-sm border border-line2 bg-background px-2 font-mono text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring",
						compact ? "h-7 min-w-[180px] text-[11px]" : "h-8 min-w-[200px] text-[12px]",
					)}
				/>
				<Button type="button" size="xs" disabled={supply.isPending} onClick={() => send(true)}>
					{inputRequest.kind === "approval"
						? m.agent_tasks_action_approve()
						: m.agent_tasks_action_submit()}
				</Button>
				<Button
					type="button"
					size="xs"
					variant="outline"
					disabled={supply.isPending}
					onClick={() => send(false)}
				>
					{m.agent_tasks_action_decline()}
				</Button>
			</div>
		</div>
	);
}
