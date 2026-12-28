import { GOAL_NOTEBOOK_KEY_PATTERN, type GoalCreateInput } from "@tsukaima/contracts";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import { Play } from "lucide-react";
import { m } from "@/paraglide/messages";

export type GoalCreateDraft = {
	readonly adapterKind: "device" | "workflow";
	readonly maxTurns: number;
	readonly mode: "complete_when_done" | "open_ended";
	readonly notebook: string;
	readonly objective: string;
	readonly targetId: string;
	readonly title: string;
};

export const DEFAULT_GOAL_CREATE_DRAFT: GoalCreateDraft = {
	adapterKind: "device",
	maxTurns: 24,
	mode: "complete_when_done",
	notebook: "",
	objective: "",
	targetId: "",
	title: "",
};

export function isGoalNotebookInvalid(value: string): boolean {
	const notebook = value.trim();
	return notebook.length > 0 && !GOAL_NOTEBOOK_KEY_PATTERN.test(notebook);
}

export function buildGoalCreateInput(draft: GoalCreateDraft): GoalCreateInput {
	const notebook = draft.notebook.trim();
	const targetId = draft.targetId.trim();
	const title = draft.title.trim();
	return {
		adapterKind: draft.adapterKind,
		budget: { maxModelTurns: draft.maxTurns },
		...(notebook.length > 0 ? { notebook } : {}),
		objective: draft.objective.trim(),
		stopPolicy: { mode: draft.mode },
		...(targetId.length > 0 ? { targetId } : {}),
		...(title.length > 0 ? { title } : {}),
	};
}

export function GoalCreateForm({
	draft,
	errorText,
	isPending,
	onChange,
	onSubmit,
}: {
	readonly draft: GoalCreateDraft;
	readonly errorText: string | null;
	readonly isPending: boolean;
	readonly onChange: (patch: Partial<GoalCreateDraft>) => void;
	readonly onSubmit: (input: GoalCreateInput) => void;
}) {
	const notebookInvalid = isGoalNotebookInvalid(draft.notebook);
	const submitDisabled = isPending || draft.objective.trim().length === 0 || notebookInvalid;
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (submitDisabled) return;
				onSubmit(buildGoalCreateInput(draft));
			}}
			className="space-y-4 rounded-xl border border-border bg-card p-5"
		>
			<div className="text-base font-medium">{m.goals_create_heading()}</div>
			<div className="grid gap-3 sm:grid-cols-2">
				<div className="flex flex-col gap-1 text-xs">
					<span className="text-muted-foreground">{m.goals_field_adapter()}</span>
					<Select value={draft.adapterKind} onValueChange={(value) =>
							onChange({ adapterKind: value as GoalCreateDraft["adapterKind"] })}>
						<SelectTrigger aria-label={m.goals_field_adapter()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
							{ label: m.goals_adapter_device(), value: "device" },
							{ label: m.goals_adapter_workflow(), value: "workflow" },
						]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="flex flex-col gap-1 text-xs">
					<span className="text-muted-foreground">{m.goals_field_mode()}</span>
					<Select value={draft.mode} onValueChange={(value) =>
							onChange({ mode: value as GoalCreateDraft["mode"] })}>
						<SelectTrigger aria-label={m.goals_field_mode()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
							{ label: m.goals_mode_bounded(), value: "complete_when_done" },
							{ label: m.goals_mode_open_ended(), value: "open_ended" },
						]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<label className="space-y-1 text-xs">
					<span className="text-muted-foreground">{m.goals_field_title()}</span>
					<input
						type="text"
						value={draft.title}
						onChange={(e) => onChange({ title: e.target.value })}
						placeholder={m.goals_title_placeholder()}
						className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
					/>
				</label>
				<label className="space-y-1 text-xs">
					<span className="text-muted-foreground">{m.goals_field_target()}</span>
					<input
						type="text"
						value={draft.targetId}
						onChange={(e) => onChange({ targetId: e.target.value })}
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
					value={draft.objective}
					onChange={(e) => onChange({ objective: e.target.value })}
					placeholder={m.goals_objective_placeholder()}
					className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs"
				/>
			</label>

			<label className="block space-y-1 text-xs">
				<span className="text-muted-foreground">{m.goals_create_notebook_label()}</span>
				<input
					type="text"
					value={draft.notebook}
					onChange={(e) => onChange({ notebook: e.target.value })}
					placeholder={m.goals_create_notebook_hint()}
					aria-invalid={notebookInvalid}
					{...(notebookInvalid
						? { "aria-describedby": "goal-create-notebook-error" }
						: {})}
					className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
				/>
				{notebookInvalid ? (
					<p
						id="goal-create-notebook-error"
						role="alert"
						className="text-xs text-destructive"
					>
						{m.goals_create_notebook_invalid()}
					</p>
				) : null}
			</label>

			<label className="block max-w-[180px] space-y-1 text-xs">
				<span className="text-muted-foreground">{m.goals_field_max_turns()}</span>
				<input
					type="number"
					min={1}
					max={1000}
					value={draft.maxTurns}
					onChange={(e) =>
						onChange({ maxTurns: Math.max(1, Number(e.target.value) || 24) })
					}
					className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
				/>
			</label>

			{errorText ? <p className="text-xs text-destructive">{errorText}</p> : null}

			<button
				type="submit"
				disabled={submitDisabled}
				className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
			>
				<Play className="size-3.5" />
				{m.goals_start_button()}
			</button>
		</form>
	);
}
