"use client";

import { GOAL_NOTEBOOK_KEY_PATTERN, type GoalCreateInput } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	Field,
	Input,
	NumberInput,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "@tsukaima/ui";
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
	disabled = false,
	onChange,
	onSubmit,
	onCancel,
}: {
	readonly draft: GoalCreateDraft;
	readonly errorText: string | null;
	readonly isPending: boolean;
	readonly disabled?: boolean;
	readonly onChange: (patch: Partial<GoalCreateDraft>) => void;
	readonly onSubmit: (input: GoalCreateInput) => void;
	readonly onCancel?: () => void;
}) {
	const notebookInvalid = isGoalNotebookInvalid(draft.notebook);
	const turnsInvalid = !Number.isFinite(draft.maxTurns) || draft.maxTurns < 1 || draft.maxTurns > 1000;
	const submitDisabled =
		disabled || isPending || draft.objective.trim().length === 0 || notebookInvalid || turnsInvalid;

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (submitDisabled) return;
				onSubmit(buildGoalCreateInput(draft));
			}}
			className="space-y-4"
		>
			<Field label={m.goals_field_objective()} required>
				<Textarea
					rows={4}
					maxLength={4_000}
					required
					value={draft.objective}
					onValueChange={(objective) => onChange({ objective })}
					placeholder={m.goals_objective_placeholder()}
				/>
			</Field>

			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={m.goals_field_title()}>
					<Input
						type="text"
						maxLength={200}
						value={draft.title}
						onValueChange={(title) => onChange({ title })}
						placeholder={m.goals_title_placeholder()}
					/>
				</Field>
				<Field label={m.goals_field_target()}>
					<Input
						type="text"
						mono
						maxLength={128}
						value={draft.targetId}
						onValueChange={(targetId) => onChange({ targetId })}
						placeholder="device-target-1"
					/>
				</Field>
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={m.goals_field_adapter()}>
					<Select
						value={draft.adapterKind}
						onValueChange={(value) =>
							onChange({ adapterKind: value as GoalCreateDraft["adapterKind"] })
						}
					>
						<SelectTrigger aria-label={m.goals_field_adapter()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="device" label={m.goals_adapter_device()}>
								{m.goals_adapter_device()}
							</SelectItem>
							<SelectItem value="workflow" label={m.goals_adapter_workflow()}>
								{m.goals_adapter_workflow()}
							</SelectItem>
						</SelectContent>
					</Select>
				</Field>
				<Field label={m.goals_field_mode()}>
					<Select
						value={draft.mode}
						onValueChange={(value) => onChange({ mode: value as GoalCreateDraft["mode"] })}
					>
						<SelectTrigger aria-label={m.goals_field_mode()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="complete_when_done" label={m.goals_mode_bounded()}>
								{m.goals_mode_bounded()}
							</SelectItem>
							<SelectItem value="open_ended" label={m.goals_mode_open_ended()}>
								{m.goals_mode_open_ended()}
							</SelectItem>
						</SelectContent>
					</Select>
				</Field>
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<Field
					label={m.goals_create_notebook_label()}
					{...(notebookInvalid
						? { error: m.goals_create_notebook_invalid() }
						: { hint: m.goals_create_notebook_hint() })}
				>
					<Input
						type="text"
						mono
						value={draft.notebook}
						invalid={notebookInvalid}
						onValueChange={(notebook) => onChange({ notebook })}
						placeholder={m.goals_create_notebook_hint()}
					/>
				</Field>
				<Field label={m.goals_field_max_turns()}>
					<NumberInput
						min={1}
						max={1_000}
						step={1}
						unit={m.tasks_v2_goal_max_turns_unit()}
						value={draft.maxTurns}
						invalid={turnsInvalid}
						onValueChange={(maxTurns) => onChange({ maxTurns })}
					/>
				</Field>
			</div>

			{errorText ? <Banner tone="danger" variant="block" title={errorText} /> : null}

			<div className="flex items-center justify-end gap-2 pt-2">
				{onCancel ? (
					<Button type="button" variant="ghost" disabled={isPending} onClick={onCancel}>
						{m.tasks_v2_goal_create_cancel()}
					</Button>
				) : null}
				<Button
					type="submit"
					variant="primary"
					loading={isPending}
					disabled={submitDisabled}
					leadingIcon={<Play aria-hidden="true" />}
				>
					{m.goals_start_button()}
				</Button>
			</div>
		</form>
	);
}
