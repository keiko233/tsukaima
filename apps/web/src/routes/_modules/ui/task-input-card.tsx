"use client";

import { useMutation } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import type { AgentTaskSummary } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/button";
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
				"border border-warning bg-warning-soft",
				compact ? "mt-1.5 rounded-md p-2 text-xs" : "rounded-xl p-3 text-xs",
			)}
		>
			<div className="flex items-center gap-1.5 font-medium text-warning">
				<TriangleAlert aria-hidden="true" className={compact ? "size-3 shrink-0" : "size-3.5"} />
				<span>{agentTaskInputKindLabel(inputRequest.kind)}</span>
			</div>
			<p className="mt-1 whitespace-pre-wrap text-ink">{inputRequest.prompt}</p>
			<div className={cn("flex flex-col", compact ? "mt-1.5 gap-1.5" : "mt-2 gap-2")}>
				<input
					type="text"
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
					placeholder={m.agent_tasks_input_placeholder()}
					className={cn(
						"w-full min-w-0 rounded-sm border border-line2 bg-background px-2 font-mono text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring",
						compact ? "h-7 text-xs" : "h-8 text-xs",
					)}
				/>
				<div className={cn("flex flex-wrap items-center", compact ? "gap-1.5" : "gap-2")}>
					<Button variant="primary" type="button" size="sm" disabled={supply.isPending} onClick={() => send(true)}>
						{inputRequest.kind === "approval"
							? m.agent_tasks_action_approve()
							: m.agent_tasks_action_submit()}
					</Button>
					<Button type="button" size="sm" variant="secondary" disabled={supply.isPending} onClick={() => send(false)}>
						{m.agent_tasks_action_decline()}
					</Button>
				</div>
			</div>
		</div>
	);
}
