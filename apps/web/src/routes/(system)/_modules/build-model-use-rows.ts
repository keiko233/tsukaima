import {
	NATIVE_DECISION_MODELS,
	type ModelRoutingView,
	type SettingsView,
} from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";
import { modelOptionLabel } from "../../_modules/policy/conversation-policy-fields";
import {
	BACKGROUND_ROLE_CAPABILITIES,
	MEDIA_ROLE_CAPABILITIES,
	roleMeta,
	type ModelUseRow,
	type SavedModelPolicyMeta,
} from "./model-routing-types";

export function indexSavedPolicies(
	rawPolicies: readonly unknown[] | undefined,
): Map<string, SavedModelPolicyMeta> {
	const map = new Map<string, SavedModelPolicyMeta>();
	for (const item of rawPolicies ?? []) {
		const record = item as {
			capability?: string;
			thinkingLevel?: string | null;
			maxOutputTokens?: number | null;
		};
		if (typeof record.capability !== "string") continue;
		const thinking =
			record.thinkingLevel === "off" ||
			record.thinkingLevel === "low" ||
			record.thinkingLevel === "medium" ||
			record.thinkingLevel === "high"
				? record.thinkingLevel
				: undefined;
		map.set(record.capability, {
			capability: record.capability,
			...(thinking === undefined ? {} : { thinking }),
			...(typeof record.maxOutputTokens === "number"
				? { maxOutputTokens: record.maxOutputTokens }
				: {}),
		});
	}
	return map;
}

export function buildModelUseGroups({
	settings,
	routing,
	policyMetaByCapability,
	providerNames,
}: {
	readonly settings: SettingsView | undefined;
	readonly routing: ModelRoutingView | undefined;
	readonly policyMetaByCapability: ReadonlyMap<string, SavedModelPolicyMeta>;
	readonly providerNames?: ReadonlyMap<string, string> | undefined;
}): {
	readonly talkingRows: ModelUseRow[];
	readonly backgroundRows: ModelUseRow[];
	readonly mediaRows: ModelUseRow[];
	readonly allRows: ModelUseRow[];
} {
	const available = settings?.availableModels ?? [];
	const sidechatOptions = new Map<string, string>();
	for (const model of NATIVE_DECISION_MODELS) {
		sidechatOptions.set(model.id, `${model.label} · ${model.apiKeyEnv}`);
	}
	for (const model of settings?.models ?? []) {
		if (!sidechatOptions.has(model.id)) {
			sidechatOptions.set(model.id, modelOptionLabel(model, providerNames));
		}
	}
	const sidechatOptionList = [...sidechatOptions].map(([value, label]) => ({ label, value }));
	const memoryOptions = available.map((model) => ({
		label: modelOptionLabel(model, providerNames),
		value: model.id,
	}));

	const talkingRows: ModelUseRow[] = [
		{
			kind: "settings-selection",
			id: "chat",
			group: "talking",
			label: m.settings_models_role_chat(),
			hint: m.settings_models_hint_chat(),
			value: settings?.chatModel,
			thinking: settings?.chatThinking,
			hasThinking: true,
			field: "chatModel",
			thinkingField: "chatThinking",
			noneLabel: m.settings_model_active(),
			unavailableLabel: m.settings_model_unavailable(),
			options: available,
		},
		{
			kind: "settings-selection",
			id: "workspace",
			group: "talking",
			label: m.settings_models_role_workspace(),
			hint: m.settings_models_hint_workspace(),
			value: settings?.workspaceModel,
			thinking: settings?.workspaceThinking,
			hasThinking: true,
			field: "workspaceModel",
			thinkingField: "workspaceThinking",
			noneLabel: m.settings_model_active(),
			unavailableLabel: m.settings_model_unavailable(),
			options: available,
		},
	];

	const roleMap = new Map((routing?.roles ?? []).map((role) => [role.capability, role]));
	const toRoleRow = (capability: string): ModelUseRow | null => {
		const role = roleMap.get(capability);
		if (role === undefined) return null;
		const meta = roleMeta(capability);
		return {
			kind: "role",
			id: capability,
			group: meta.group,
			label: meta.label,
			hint: meta.hint,
			capability,
			role,
			policyMeta: policyMetaByCapability.get(capability),
		};
	};

	const backgroundRows: ModelUseRow[] = [
		{
			kind: "settings-id",
			id: "gate",
			group: "background",
			label: m.settings_gate_model_label(),
			hint: m.settings_models_hint_gate(),
			value: settings?.gateModelId,
			field: "gateModelId",
			noneLabel: m.settings_gate_model_default(),
			unavailableLabel: m.settings_sidechat_model_unavailable(),
			options: sidechatOptionList,
		},
		{
			kind: "settings-id",
			id: "sidechat",
			group: "background",
			label: m.settings_sidechat_model_label(),
			hint: m.settings_models_hint_sidechat(),
			value: settings?.sidechatModelId,
			field: "sidechatModelId",
			noneLabel: m.settings_sidechat_model_active(),
			unavailableLabel: m.settings_sidechat_model_unavailable(),
			options: sidechatOptionList,
		},
		{
			kind: "settings-id",
			id: "memory",
			group: "background",
			label: m.settings_memory_model_label(),
			hint: m.settings_models_hint_memory(),
			value: settings?.memoryModelId,
			field: "memoryModelId",
			noneLabel: m.settings_memory_model_active(),
			unavailableLabel: m.settings_memory_model_unavailable(),
			options: memoryOptions,
		},
		{
			kind: "settings-selection",
			id: "hygiene",
			group: "background",
			label: m.settings_hygiene_model_label(),
			hint: m.settings_models_hint_hygiene(),
			value: settings?.hygieneModel,
			hasThinking: false,
			field: "hygieneModel",
			noneLabel: m.settings_hygiene_model_default(),
			unavailableLabel: m.settings_model_unavailable(),
			options: available,
		},
		...BACKGROUND_ROLE_CAPABILITIES.map(toRoleRow).filter(
			(row): row is ModelUseRow => row !== null,
		),
	];

	const mediaRows: ModelUseRow[] = MEDIA_ROLE_CAPABILITIES.map(toRoleRow).filter(
		(row): row is ModelUseRow => row !== null,
	);

	return {
		talkingRows,
		backgroundRows,
		mediaRows,
		allRows: [...talkingRows, ...backgroundRows, ...mediaRows],
	};
}
