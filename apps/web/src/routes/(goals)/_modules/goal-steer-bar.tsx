"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp } from "lucide-react";
import { useState } from "react";
import type { GoalControlMode } from "@tsukaima/contracts";
import { Button, Input, SegmentedControl, useUnsavedChanges } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

/** Composer for a running goal. Goals take steering through goals.send, not the chat send path. */
export function GoalSteerBar({ goalId }: { readonly goalId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [text, setText] = useState("");
	const [mode, setMode] = useState<GoalControlMode>("steer");

	const send = useMutation(
		orpc.admin.goals.send.mutationOptions({
			onError: (error) =>
				toast.error(m.goals_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setText("");
				await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
			},
		}),
	);

	const submit = async (): Promise<boolean> => {
		const trimmed = text.trim();
		if (disconnected || send.isPending || trimmed.length === 0) return false;
		try {
			await send.mutateAsync({ goalId, message: trimmed, mode });
			return true;
		} catch {
			return false;
		}
	};

	const dirty = text.trim().length > 0;
	useUnsavedChanges({
		dirty,
		name: m.goals_field_control_mode(),
		count: dirty ? 1 : 0,
		save: submit,
		discard: () => setText(""),
	});

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
			className="shrink-0 border-t border-border bg-background px-6 py-3 max-md:px-4"
		>
			<div className="mx-auto flex w-full max-w-form flex-wrap items-center gap-2 rounded-xl border border-input bg-card p-1.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring">
				<SegmentedControl<GoalControlMode>
					size="sm"
					aria-label={m.goals_field_control_mode()}
					value={mode}
					onValueChange={setMode}
					options={[
						{ value: "steer", label: m.goals_control_steer() },
						{ value: "follow_up", label: m.goals_control_follow_up() },
						{ value: "update_objective", label: m.goals_control_update_objective() },
					]}
				/>
				<Input
					type="text"
					size="sm"
					className="min-w-[160px] flex-1 border-0 bg-transparent focus-within:outline-none"
					value={text}
					onValueChange={setText}
					aria-label={m.tasks_v2_goal_composer_placeholder()}
					placeholder={m.tasks_v2_goal_composer_placeholder()}
				/>
				<Button
					type="submit"
					size="sm"
					variant="primary"
					loading={send.isPending}
					disabled={disconnected || send.isPending || text.trim().length === 0}
					leadingIcon={<ArrowUp aria-hidden="true" />}
				>
					{m.goals_action_send()}
				</Button>
			</div>
		</form>
	);
}
