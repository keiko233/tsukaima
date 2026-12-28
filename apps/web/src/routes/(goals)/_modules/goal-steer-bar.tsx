"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp } from "lucide-react";
import { useRef, useState } from "react";
import type { GoalControlMode } from "@tsukaima/contracts";
import { Button, Input, SegmentedControl, useUnsavedChanges } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { clearSentGoalText } from "./goal-steer-helpers";

/** Composer for a running goal. Goals take steering through goals.send, not the chat send path. */
export function GoalSteerBar({ goalId }: { readonly goalId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [text, setText] = useState("");
	const [mode, setMode] = useState<GoalControlMode>("steer");
	const sendingRef = useRef(false);

	const send = useMutation(
		orpc.admin.goals.send.mutationOptions({
			onError: (error) =>
				toast.error(m.goals_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (_result, variables) => {
				// T3: Clear only what was sent; keep anything typed while sending.
				setText((current) => clearSentGoalText(current, variables.message));
				await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
			},
		}),
	);

	const submit = async (): Promise<boolean> => {
		const trimmed = text.trim();
		if (disconnected || send.isPending || sendingRef.current || trimmed.length === 0) return false;
		sendingRef.current = true;
		try {
			await send.mutateAsync({ goalId, message: trimmed, mode });
			return true;
		} catch {
			return false;
		} finally {
			sendingRef.current = false;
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
			<div className="mx-auto flex w-full max-w-form flex-col gap-2 rounded-xl border border-input bg-card p-1.5 md:flex-row md:items-center focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring">
				<SegmentedControl<GoalControlMode>
					size="sm"
					className="self-start md:shrink-0 md:self-auto"
					aria-label={m.goals_field_control_mode()}
					value={mode}
					onValueChange={setMode}
					options={[
						{ value: "steer", label: m.goals_control_steer() },
						{ value: "follow_up", label: m.goals_control_follow_up() },
						{ value: "update_objective", label: m.goals_control_update_objective() },
					]}
				/>
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<Input
						type="text"
						size="sm"
						className="min-w-0 flex-1 border-0 bg-transparent focus-within:outline-none"
						value={text}
						onValueChange={setText}
						aria-label={m.tasks_v2_goal_composer_placeholder()}
						placeholder={m.tasks_v2_goal_composer_placeholder()}
					/>
					<Button
						type="submit"
						size="sm"
						variant="primary"
						className="shrink-0"
						loading={send.isPending}
						disabled={disconnected || send.isPending || text.trim().length === 0}
						leadingIcon={<ArrowUp aria-hidden="true" />}
					>
						{m.goals_action_send()}
					</Button>
				</div>
			</div>
		</form>
	);
}
