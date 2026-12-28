"use client";

import { Trash2 } from "lucide-react";
import {
	aiProviderApiModeSchema,
	aiProviderModelTypeSchema,
	type AiProviderModel,
	type AiProviderModelType,
	type AiProviderReasoningLevel,
} from "@tsukaima/contracts";
import {
	Button,
	Chip,
	Field,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { thinkingLevelLabel } from "../../_modules/policy/conversation-policy-fields";

export function modelTypeLabel(type: AiProviderModelType): string {
	switch (type) {
		case "chat":
			return m.settings_provider_type_chat();
		case "classifier":
			return m.settings_provider_type_classifier();
		case "embedding":
			return m.settings_provider_type_embedding();
		case "image":
			return m.settings_provider_type_image();
		case "video":
			return m.settings_provider_type_video();
		case "audio":
			return m.settings_provider_type_audio();
	}
}

export function modelCapTags(model: AiProviderModel): string[] {
	const tags: string[] = [];
	if (model.supportsTools) tags.push(m.settings_ai_providers_cap_tools());
	if (model.supportsReasoning) tags.push(m.settings_ai_providers_cap_reasoning());
	if (model.supportsImage) tags.push(m.settings_provider_cap_vision());
	if (model.supportsImageGeneration || model.supportsVideoGeneration) {
		tags.push(m.settings_provider_cap_gen());
	}
	if (
		model.supportsAudio ||
		model.supportsAudioOutput ||
		model.supportsTts ||
		model.supportsTranscribe
	) {
		tags.push(m.settings_provider_cap_audio());
	}
	if (model.supportsVideoInput) tags.push(m.settings_provider_cap_video());
	if (model.modelType === "embedding") tags.push(m.settings_provider_cap_embed());
	return tags;
}

function ApiModeSelect({
	onChange,
	value,
}: {
	readonly onChange: (value: AiProviderModel["apiMode"]) => void;
	readonly value: AiProviderModel["apiMode"];
}) {
	return (
		<Select value={value} onValueChange={(next) => onChange(aiProviderApiModeSchema.parse(next))}>
			<SelectTrigger className="w-full">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="inherit">{m.settings_ai_providers_api_mode_inherit()}</SelectItem>
				<SelectItem value="openai-completions">
					{m.settings_ai_providers_api_mode_completions()}
				</SelectItem>
				<SelectItem value="openai-responses">
					{m.settings_ai_providers_api_mode_responses()}
				</SelectItem>
			</SelectContent>
		</Select>
	);
}

export function ModelDetailEditor({
	model,
	supportsApiMode,
	disabled,
	onUpdate,
	onRemove,
}: {
	readonly model: AiProviderModel;
	readonly supportsApiMode: boolean;
	readonly disabled: boolean;
	readonly onUpdate: (next: AiProviderModel) => void;
	readonly onRemove: () => void;
}) {
	const toggleCap = (
		key: "supportsImage" | "supportsReasoning" | "supportsSidechat" | "supportsTools",
		label: string,
	) => (
		<Chip
			selected={model[key]}
			disabled={disabled}
			onSelectedChange={(selected) => onUpdate({ ...model, [key]: selected })}
		>
			{label}
		</Chip>
	);

	return (
		<div className="flex flex-col gap-3 bg-sunk px-4 py-3">
			<div role="group" aria-label={m.settings_provider_col_caps()} className="flex flex-wrap gap-2">
				{toggleCap("supportsTools", m.settings_ai_providers_cap_tools())}
				{toggleCap("supportsReasoning", m.settings_ai_providers_cap_reasoning())}
				{toggleCap("supportsImage", m.settings_ai_providers_cap_image())}
				{toggleCap("supportsSidechat", m.settings_ai_providers_cap_sidechat())}
			</div>
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={m.settings_ai_providers_model_type()}>
					<Select
						disabled={disabled}
						value={model.modelType}
						onValueChange={(value) =>
							onUpdate({ ...model, modelType: aiProviderModelTypeSchema.parse(value) })
						}
					>
						<SelectTrigger className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{aiProviderModelTypeSchema.options.map((option) => (
								<SelectItem key={option} value={option}>
									{modelTypeLabel(option)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				{supportsApiMode ? (
					<Field label={m.settings_ai_providers_api_mode()}>
						<ApiModeSelect
							value={model.apiMode}
							onChange={(apiMode) => onUpdate({ ...model, apiMode })}
						/>
					</Field>
				) : null}
			</div>
			{model.supportsReasoning ? (
				<Field label={m.settings_models_panel_effort()}>
					<div className="overflow-x-auto pb-1">
						<SegmentedControl
							size="sm"
							disabled={disabled}
							aria-label={m.settings_models_panel_effort()}
							value={model.defaultReasoningLevel}
							onValueChange={(value) =>
								onUpdate({
									...model,
									defaultReasoningLevel: value as AiProviderReasoningLevel,
								})
							}
							options={model.reasoningLevels.map((level) => ({
								value: level,
								label: thinkingLevelLabel(level),
							}))}
						/>
					</div>
				</Field>
			) : null}
			<div className="flex items-center justify-between gap-2">
				<span className="font-mono text-xs text-muted-foreground">
					{model.contextWindow.toLocaleString()} ctx · {model.maxOutputTokens.toLocaleString()} out
				</span>
				<Button
					size="sm"
					variant="ghost"
					disabled={disabled}
					leadingIcon={<Trash2 aria-hidden="true" />}
					onClick={onRemove}
				>
					{m.settings_ai_providers_model_remove()}
				</Button>
			</div>
		</div>
	);
}
