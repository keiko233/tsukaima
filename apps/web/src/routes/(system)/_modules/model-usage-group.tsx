"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NATIVE_DECISION_MODELS } from "@tsukaima/contracts";
import { EditorialGroup, PreferenceRow } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { modelOptionLabel } from "../../_modules/policy/conversation-policy-fields";
import { ModelIdPicker, SelectionPicker, ThinkingPicker } from "./model-controls";

/**
 * One row per purpose backed by runtime settings (chat, workspace, sidechat, gate, memory,
 * hygiene). Role routing policies live in `ModelRoleCards`.
 */
export function ModelUsageGroup() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const updateSettings = useMutation(
		orpc.admin.settings.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
			},
		}),
	);

	if (settingsQuery.isError) {
		return (
			<p role="alert" className="text-sm text-destructive">
				{settingsQuery.error.message}
			</p>
		);
	}

	const settings = settingsQuery.data;
	const disabled = updateSettings.isPending;
	const available = settings?.availableModels ?? [];
	const sidechatOptions = [
		...NATIVE_DECISION_MODELS.map((model) => ({
			label: `${model.label} · ${model.apiKeyEnv}`,
			value: model.id,
		})),
		...(settings?.models ?? []).map((model) => ({
			label: modelOptionLabel(model),
			value: model.id,
		})),
	];
	const memoryOptions = available.map((model) => ({
		label: modelOptionLabel(model),
		value: model.id,
	}));

	return (
		<EditorialGroup framed title={m.settings_models_group_usage()}>
			<PreferenceRow label={m.settings_models_role_chat()}>
				<div className="flex gap-2">
					<SelectionPicker
						ariaLabel={m.settings_models_role_chat()}
						disabled={disabled}
						models={available}
						noneLabel={m.settings_model_active()}
						unavailableLabel={m.settings_model_unavailable()}
						value={settings?.chatModel}
						onChange={(value) => updateSettings.mutate({ chatModel: value ?? null })}
					/>
					<ThinkingPicker
						ariaLabel={m.settings_chat_effort_label()}
						disabled={disabled}
						value={settings?.chatThinking}
						onChange={(value) => updateSettings.mutate({ chatThinking: value })}
					/>
				</div>
			</PreferenceRow>
			<PreferenceRow label={m.settings_models_role_workspace()}>
				<div className="flex gap-2">
					<SelectionPicker
						ariaLabel={m.settings_models_role_workspace()}
						disabled={disabled}
						models={available}
						noneLabel={m.settings_model_active()}
						unavailableLabel={m.settings_model_unavailable()}
						value={settings?.workspaceModel}
						onChange={(value) => updateSettings.mutate({ workspaceModel: value ?? null })}
					/>
					<ThinkingPicker
						ariaLabel={m.settings_workspace_effort_label()}
						disabled={disabled}
						value={settings?.workspaceThinking}
						onChange={(value) => updateSettings.mutate({ workspaceThinking: value })}
					/>
				</div>
			</PreferenceRow>
			<PreferenceRow label={m.settings_sidechat_model_label()}>
				<ModelIdPicker
					ariaLabel={m.settings_sidechat_model_label()}
					disabled={disabled}
					noneLabel={m.settings_sidechat_model_active()}
					options={sidechatOptions}
					unavailableLabel={m.settings_sidechat_model_unavailable()}
					value={settings?.sidechatModelId}
					onChange={(value) => updateSettings.mutate({ sidechatModelId: value })}
				/>
			</PreferenceRow>
			<PreferenceRow label={m.settings_gate_model_label()}>
				<ModelIdPicker
					ariaLabel={m.settings_gate_model_label()}
					disabled={disabled}
					noneLabel={m.settings_gate_model_default()}
					options={sidechatOptions}
					unavailableLabel={m.settings_sidechat_model_unavailable()}
					value={settings?.gateModelId}
					onChange={(value) => updateSettings.mutate({ gateModelId: value })}
				/>
			</PreferenceRow>
			<PreferenceRow label={m.settings_memory_model_label()}>
				<ModelIdPicker
					ariaLabel={m.settings_memory_model_label()}
					disabled={disabled}
					noneLabel={m.settings_memory_model_active()}
					options={memoryOptions}
					unavailableLabel={m.settings_memory_model_unavailable()}
					value={settings?.memoryModelId}
					onChange={(value) => updateSettings.mutate({ memoryModelId: value })}
				/>
			</PreferenceRow>
			<PreferenceRow label={m.settings_hygiene_model_label()}>
				<SelectionPicker
					ariaLabel={m.settings_hygiene_model_label()}
					disabled={disabled}
					models={available}
					noneLabel={m.settings_hygiene_model_default()}
					unavailableLabel={m.settings_model_unavailable()}
					value={settings?.hygieneModel}
					onChange={(value) => updateSettings.mutate({ hygieneModel: value ?? null })}
				/>
			</PreferenceRow>
			{settings !== undefined && available.length === 0 ? (
				<p className="px-4 py-3 text-xs text-amber">{m.settings_model_defaults_empty()}</p>
			) : null}
		</EditorialGroup>
	);
}
