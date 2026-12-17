import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Play, Target } from "lucide-react";
import { useState } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { FieldSelect } from "../../_modules/ui/field-select";

export function GoalsIndexPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [title, setTitle] = useState("");
	const [objective, setObjective] = useState("");
	const [adapterKind, setAdapterKind] = useState<"device" | "workflow">("device");
	const [targetId, setTargetId] = useState("");
	const [mode, setMode] = useState<"complete_when_done" | "open_ended">("complete_when_done");
	const [maxTurns, setMaxTurns] = useState(24);
	const [errorText, setErrorText] = useState<string | null>(null);

	const createGoal = useMutation(
		orpc.admin.goals.create.mutationOptions({
			onError: (err) => setErrorText(err.message),
			onSuccess: async (res) => {
				setErrorText(null);
				setTitle("");
				setObjective("");
				await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
				void navigate({ params: { goalId: res.goalId }, to: "/goals/$goalId" });
			},
		}),
	);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto p-6">
			<div className="mx-auto w-full max-w-2xl space-y-6">
				<div className="space-y-1">
					<div className="flex items-center gap-2">
						<Target className="size-5 text-primary" />
						<h1 className="text-lg font-semibold">{m.goals_title()}</h1>
					</div>
					<p className="text-xs text-muted-foreground">{m.goals_subtitle()}</p>
				</div>

				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (objective.trim().length === 0) return;
						createGoal.mutate({
							adapterKind,
							budget: { maxModelTurns: maxTurns },
							objective: objective.trim(),
							stopPolicy: { mode },
							...(targetId.trim().length > 0 ? { targetId: targetId.trim() } : {}),
							...(title.trim().length > 0 ? { title: title.trim() } : {}),
						});
					}}
					className="space-y-4 rounded-xl border border-border bg-card p-5"
				>
					<div className="text-sm font-medium">{m.goals_create_heading()}</div>
					<div className="grid gap-3 sm:grid-cols-2">
						<div className="flex flex-col gap-1 text-xs">
							<span className="text-muted-foreground">{m.goals_field_adapter()}</span>
							<FieldSelect
								label={m.goals_field_adapter()}
								options={[
									{ label: m.goals_adapter_device(), value: "device" },
									{ label: m.goals_adapter_workflow(), value: "workflow" },
								]}
								value={adapterKind}
								onChange={(value) => setAdapterKind(value as "device" | "workflow")}
							/>
						</div>
						<div className="flex flex-col gap-1 text-xs">
							<span className="text-muted-foreground">{m.goals_field_mode()}</span>
							<FieldSelect
								label={m.goals_field_mode()}
								options={[
									{ label: m.goals_mode_bounded(), value: "complete_when_done" },
									{ label: m.goals_mode_open_ended(), value: "open_ended" },
								]}
								value={mode}
								onChange={(value) =>
									setMode(value as "complete_when_done" | "open_ended")
								}
							/>
						</div>
					</div>

					<div className="grid gap-3 sm:grid-cols-2">
						<label className="space-y-1 text-xs">
							<span className="text-muted-foreground">{m.goals_field_title()}</span>
							<input
								type="text"
								value={title}
								onChange={(e) => setTitle(e.target.value)}
								placeholder={m.goals_title_placeholder()}
								className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
							/>
						</label>
						<label className="space-y-1 text-xs">
							<span className="text-muted-foreground">{m.goals_field_target()}</span>
							<input
								type="text"
								value={targetId}
								onChange={(e) => setTargetId(e.target.value)}
								placeholder="android:host:5555"
								className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
							/>
						</label>
					</div>

					<label className="block space-y-1 text-xs">
						<span className="text-muted-foreground">{m.goals_field_objective()}</span>
						<textarea
							rows={4}
							required
							value={objective}
							onChange={(e) => setObjective(e.target.value)}
							placeholder={m.goals_objective_placeholder()}
							className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs"
						/>
					</label>

					<label className="block max-w-[180px] space-y-1 text-xs">
						<span className="text-muted-foreground">{m.goals_field_max_turns()}</span>
						<input
							type="number"
							min={1}
							max={1000}
							value={maxTurns}
							onChange={(e) => setMaxTurns(Math.max(1, Number(e.target.value) || 24))}
							className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
						/>
					</label>

					{errorText ? <p className="text-xs text-destructive">{errorText}</p> : null}

					<button
						type="submit"
						disabled={createGoal.isPending || objective.trim().length === 0}
						className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
					>
						<Play className="size-3.5" />
						{m.goals_start_button()}
					</button>
				</form>
			</div>
		</div>
	);
}
