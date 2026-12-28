import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import { Send } from "lucide-react";
import { useState } from "react";
import type { GoalControlMode } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";

/** Composer for a running goal. Goals take steering through goals.send, not the chat send path. */
export function GoalSteerBar({ goalId }: { goalId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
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

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (text.trim().length === 0) return;
				send.mutate({ goalId, message: text.trim(), mode });
			}}
			className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-3.5 py-2.5"
		>
			<Select value={mode} onValueChange={(value) => setMode(value as GoalControlMode)}>
				<SelectTrigger aria-label={m.goals_field_control_mode()} className={"w-40"}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{([
					{ label: m.goals_control_steer(), value: "steer" },
					{ label: m.goals_control_follow_up(), value: "follow_up" },
					{ label: m.goals_control_update_objective(), value: "update_objective" },
				]).map((option) => (
						<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<input
				type="text"
				value={text}
				onChange={(event) => setText(event.target.value)}
				placeholder={m.goals_steer_placeholder()}
				className="min-w-[200px] flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
			/>
			<button
				type="submit"
				disabled={send.isPending || text.trim().length === 0}
				className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
			>
				<Send className="size-3.5" />
				{m.goals_action_send()}
			</button>
		</form>
	);
}
