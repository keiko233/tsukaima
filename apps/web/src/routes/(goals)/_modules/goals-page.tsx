import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
	Hand,
	OctagonAlert,
	Pause,
	Play,
	Send,
	Square,
	Target,
} from "lucide-react";
import { useState } from "react";
import { TERMINAL_GOAL_STATUSES, type GoalControlMode } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { FieldSelect } from "../../_modules/ui/field-select";
import { GoalTranscript } from "./goal-transcript";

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

export function GoalDetailPage() {
	const { goalId } = useParams({ from: "/(goals)/goals/$goalId" });
	const queryClient = useQueryClient();
	const [steerText, setSteerText] = useState("");
	const [steerMode, setSteerMode] = useState<GoalControlMode>("steer");

	const goalQuery = useQuery({
		...orpc.admin.goals.get.queryOptions({ input: { goalId } }),
		refetchInterval: 3_000,
	});
	const eventsQuery = useQuery({
		...orpc.admin.goals.events.queryOptions({ input: { goalId, limit: 100 } }),
		refetchInterval: 3_000,
	});

	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() });
	};

	const pauseMutation = useMutation(
		orpc.admin.goals.pause.mutationOptions({ onSuccess: refresh }),
	);
	const resumeMutation = useMutation(
		orpc.admin.goals.resume.mutationOptions({ onSuccess: refresh }),
	);
	const stopMutation = useMutation(
		orpc.admin.goals.stop.mutationOptions({ onSuccess: refresh }),
	);
	const takeoverMutation = useMutation(
		orpc.admin.goals.takeover.mutationOptions({ onSuccess: refresh }),
	);
	const sendMutation = useMutation(
		orpc.admin.goals.send.mutationOptions({
			onSuccess: async () => {
				setSteerText("");
				await refresh();
			},
		}),
	);

	if (goalQuery.isPending) {
		return <div className="p-6 text-xs text-muted-foreground">{m.goals_loading()}</div>;
	}
	const goal = goalQuery.data;
	if (goal === null || goal === undefined) {
		return <div className="p-6 text-xs text-muted-foreground">{m.goals_not_found()}</div>;
	}

	const isTerminal = TERMINAL_GOAL_STATUSES.has(goal.status);
	const isPausedOrAttention = goal.status === "paused" || goal.status === "needs_attention";
	const events = eventsQuery.data ?? [];

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto p-6">
			<div className="mx-auto w-full max-w-4xl space-y-5">
				<div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
					<div className="space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<h1 className="text-base font-semibold">{goal.title}</h1>
							<span className="rounded bg-primary/15 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
								{goal.status}
							</span>
							<span className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
								{goal.adapterKind}
							</span>
						</div>
						<div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
							<span>id: {goal.id}</span>
							<span>stage: {goal.stage}</span>
							{goal.targetId ? <span>target: {goal.targetId}</span> : null}
							<span>mode: {goal.stopPolicy.mode}</span>
						</div>
					</div>

					<div className="flex flex-wrap items-center gap-1.5">
						{!isTerminal && !isPausedOrAttention ? (
							<button
								type="button"
								disabled={pauseMutation.isPending}
								onClick={() => pauseMutation.mutate({ goalId: goal.id })}
								className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1.5 text-xs hover:bg-muted"
							>
								<Pause className="size-3.5" />
								{m.goals_action_pause()}
							</button>
						) : null}
						{!isTerminal && isPausedOrAttention ? (
							<button
								type="button"
								disabled={resumeMutation.isPending}
								onClick={() => resumeMutation.mutate({ goalId: goal.id })}
								className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1.5 text-xs text-primary-foreground hover:opacity-90"
							>
								<Play className="size-3.5" />
								{m.goals_action_resume()}
							</button>
						) : null}
						{!isTerminal ? (
							<>
								<button
									type="button"
									disabled={takeoverMutation.isPending}
									onClick={() => takeoverMutation.mutate({ goalId: goal.id })}
									className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
								>
									<Hand className="size-3.5" />
									{m.goals_action_takeover()}
								</button>
								<button
									type="button"
									disabled={stopMutation.isPending}
									onClick={() => stopMutation.mutate({ emergency: false, goalId: goal.id })}
									className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1.5 text-xs hover:bg-muted"
								>
									<Square className="size-3.5" />
									{m.goals_action_stop()}
								</button>
								<button
									type="button"
									disabled={stopMutation.isPending}
									onClick={() => stopMutation.mutate({ emergency: true, goalId: goal.id })}
									className="inline-flex items-center gap-1 rounded bg-destructive px-2.5 py-1.5 text-xs text-destructive-foreground hover:opacity-90"
								>
									<OctagonAlert className="size-3.5" />
									{m.goals_action_emergency_stop()}
								</button>
							</>
						) : null}
					</div>
				</div>

				<div className="grid gap-4 md:grid-cols-3">
					<div className="rounded-lg border border-border bg-card p-3.5 md:col-span-2">
						<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{m.goals_field_objective()}
						</div>
						<p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed">{goal.objective}</p>
						{goal.summary ? (
							<p className="mt-2 rounded bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
								{goal.summary}
							</p>
						) : null}
						{goal.failureReason ? (
							<p className="mt-2 rounded bg-destructive/10 px-2.5 py-1.5 font-mono text-[11px] text-destructive">
								{goal.failureReason}
							</p>
						) : null}
					</div>

					<div className="space-y-2 rounded-lg border border-border bg-card p-3.5 text-xs">
						<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{m.goals_budget_heading()}
						</div>
						<div className="flex justify-between font-mono text-[11px]">
							<span>turns</span>
							<span>
								{goal.usage.modelTurns} / {goal.budget.maxModelTurns}
							</span>
						</div>
						<div className="flex justify-between font-mono text-[11px]">
							<span>actions</span>
							<span>
								{goal.usage.actions} / {goal.budget.maxActions}
							</span>
						</div>
						<div className="flex justify-between font-mono text-[11px]">
							<span>wallTime</span>
							<span>
								{Math.round(goal.usage.wallTimeMs / 1000)}s /{" "}
								{Math.round(goal.budget.maxWallTimeMs / 1000)}s
							</span>
						</div>
						<div className="flex justify-between font-mono text-[11px]">
							<span>failures</span>
							<span>
								{goal.usage.consecutiveFailures} / {goal.budget.maxConsecutiveFailures}
							</span>
						</div>
					</div>
				</div>

				{!isTerminal ? (
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (steerText.trim().length === 0) return;
							sendMutation.mutate({
								goalId: goal.id,
								message: steerText.trim(),
								mode: steerMode,
							});
						}}
						className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3"
					>
						<FieldSelect
							className="w-44"
							label={m.goals_field_control_mode()}
							options={[
								{ label: m.goals_control_steer(), value: "steer" },
								{ label: m.goals_control_follow_up(), value: "follow_up" },
								{ label: m.goals_control_update_objective(), value: "update_objective" },
							]}
							value={steerMode}
							onChange={(value) => setSteerMode(value as GoalControlMode)}
						/>
						<input
							type="text"
							value={steerText}
							onChange={(e) => setSteerText(e.target.value)}
							placeholder={m.goals_steer_placeholder()}
							className="min-w-[200px] flex-1 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
						/>
						<button
							type="submit"
							disabled={sendMutation.isPending || steerText.trim().length === 0}
							className="inline-flex items-center gap-1 rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
						>
							<Send className="size-3.5" />
							{m.goals_action_send()}
						</button>
					</form>
				) : null}

				<div className="space-y-2 rounded-lg border border-border bg-card p-4">
					<div className="text-xs font-medium">{m.goals_transcript_heading()}</div>
					<div className="relative h-[560px] min-h-0 overflow-hidden rounded-md border border-border/60">
						<GoalTranscript key={goal.sessionId} sessionId={goal.sessionId} />
					</div>
				</div>

				<div className="space-y-2 rounded-lg border border-border bg-card p-4">
					<div className="text-xs font-medium">{m.goals_events_heading()}</div>
					{events.length === 0 ? (
						<p className="text-xs text-muted-foreground">{m.goals_events_empty()}</p>
					) : (
						<div className="space-y-1.5">
							{events.map((ev) => (
								<div
									key={ev.id}
									className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/50 py-1.5 text-xs last:border-b-0"
								>
									<div className="flex items-center gap-2">
										<span className="font-mono text-[10px] text-muted-foreground">#{ev.seq}</span>
										<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
											{ev.eventType}
										</span>
										<span className="text-[11px] text-muted-foreground">{ev.actorKind}</span>
									</div>
									<code className="max-w-full truncate font-mono text-[11px] text-muted-foreground">
										{JSON.stringify(ev.payload)}
									</code>
								</div>
							))}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
