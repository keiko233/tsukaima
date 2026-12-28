import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { ModelCatalogEntry, ModelRoleRouting } from "@tsukaima/contracts";

mock.module("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: React.ReactNode; to?: string }) =>
		createElement("a", { href: to }, children),
}));

mock.module("@/paraglide/messages", () => ({
	m: {
		cancel: () => "Cancel",
		close: () => "Close",
		effort_default: () => "Default",
		settings_models_add_fallback: () => "Add fallback",
		settings_models_clear: () => "Clear policy",
		settings_models_clear_confirm: ({ role: name }: Record<string, string>) => `Clear ${name}?`,
		settings_models_remove_fallback: () => "Remove fallback",
		settings_models_cross_link: () => "Defaults stay in General settings.",
		settings_models_fallbacks: () => "Fallbacks",
		settings_models_fast_not_vision: () => "The resolved model is not vision-capable.",
		settings_models_group_conversation: () => "Conversation & workspace",
		settings_models_group_decision: () => "Decision & background",
		settings_models_group_device: () => "Device control",
		settings_models_group_vector: () => "Vector & multimodal",
		settings_models_matching_only: () => "Matching only",
		settings_models_no_eligible: () => "No model advertises this capability.",
		settings_models_primary: () => "Primary model",
		settings_models_resolved: () => "Currently serving",
		settings_models_role_audio_transcribe: () => "Speech to text",
		settings_models_role_audio_tts: () => "Text to speech",
		settings_models_role_audio_live_interactive: () => "Live interactive audio",
		settings_models_role_chat: () => "Chat",
		settings_models_role_decision: () => "Gate / decision model",
		settings_models_role_decision_fast: () => "Device Fast-Path vision model",
		settings_models_role_embedding: () => "Embedding model",
		settings_models_role_hygiene: () => "Hygiene",
		settings_models_role_image_edit: () => "Image editing",
		settings_models_role_image_generate: () => "Image generation",
		settings_models_role_media_understand: () => "Media understanding",
		settings_models_role_memory: () => "Memory consolidation",
		settings_models_role_sidechat: () => "Sidechat classifier",
		settings_models_role_video_generate: () => "Video generation",
		settings_models_role_video_image2video: () => "Image to video",
		settings_models_role_workspace: () => "Workspace",
		settings_models_show_all: () => "Show all models",
		settings_models_source_active: () => "active conversation model",
		settings_models_source_catalog: () => "first catalog match",
		settings_models_source_native: () => "native decision backend",
		settings_models_source_policy: () => "from routing policy",
		settings_models_source_policy_fallback: () => "from a policy fallback",
		settings_models_source_runtime_setting: () => "from the runtime setting",
		settings_models_thinking: () => "Default effort",
		settings_models_unavailable: () => "not offered for this role",
		settings_models_unresolved: () => "No model resolves for this role yet",
		settings_models_usage: ({ calls, input, output }: Record<string, string>) =>
			`${calls} calls · ${input} in · ${output} out`,
		settings_models_usage_cost: ({ cost }: Record<string, string>) => `≈ $${cost}`,
		toast_settings_save_failed: () => "Could not save settings",
		toast_settings_saved: () => "Settings saved",
	},
}));

mock.module("@/lib/api", () => {
	const procedure = {
		key: () => ["admin"],
		mutationOptions: () => ({ mutationFn: async () => undefined, mutationKey: ["admin"] }),
		queryOptions: () => ({ queryFn: async () => undefined, queryKey: ["admin"] }),
	};
	return {
		client: {},
		orpc: {
			admin: {
				key: () => ["admin"],
				modelPolicies: { delete: procedure, set: procedure },
				modelRouting: { get: procedure },
				settings: { get: procedure, update: procedure },
			},
		},
	};
});

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useOptionalToast: () => null,
	useToast: () => ({
		dismiss: () => {},
		error: () => "",
		info: () => "",
		loading: () => "",
		success: () => "",
		warning: () => "",
	}),
}));

const { ROLE_GROUPS, RoleRows } = await import("./model-role-cards.tsx");

const catalog: ModelCatalogEntry[] = [
	{ capabilities: ["embedding"], id: "embed-1", providerId: "provider-a" },
	{ capabilities: ["basic-chat"], id: "fast-chat", providerId: "provider-a" },
];

function role(overrides: Partial<ModelRoleRouting> = {}): ModelRoleRouting {
	return {
		capability: "embedding",
		eligible: [catalog[0] as ModelCatalogEntry],
		fallbacks: [],
		resolved: { modelId: "embed-1", providerId: "provider-a", source: "policy" },
		unavailable: false,
		usage: { calls: 3, inputTokens: 120, outputTokens: 0 },
		...overrides,
	};
}

function render(value: ModelRoleRouting): string {
	return renderToStaticMarkup(
		<RoleRows
			catalog={catalog}
			disabled={false}
			label="Embedding model"
			role={value}
			onClear={() => {}}
			onSave={() => {}}
		/>,
	);
}

describe("model role cards", () => {
	test("shows the resolved model, how it was chosen, and recent usage", () => {
		const html = render(role());
		expect(html).toContain("provider-a/embed-1");
		expect(html).toContain("from routing policy");
		expect(html).toContain("3 calls");
		expect(html).toContain("120 in");
	});

	test("shows aggregated cost only when the role usage carries it", () => {
		const withCost = render(
			role({ usage: { calls: 1, inputTokens: 10, outputTokens: 2, costUsd: 0.75 } }),
		);
		expect(withCost).toContain("≈ $0.75");
		expect(render(role())).not.toContain("≈ $");
	});

	test("explains an unresolved role instead of rendering a blank selector", () => {
		const html = render(
			role({
				eligible: [],
				resolved: undefined,
				usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
			}),
		);
		expect(html).toContain("No model resolves for this role yet");
		expect(html).toContain("No model advertises this capability");
	});

	test("flags a resolved model the role does not actually offer", () => {
		const html = render(
			role({
				resolved: { modelId: "fast-chat", providerId: "provider-a", source: "active" },
				unavailable: true,
			}),
		);
		expect(html).toContain("active conversation model");
		expect(html).toContain("not offered for this role");
	});

	test("offers only matching models by default and every model on demand", () => {
		const html = render(role());
		expect(html).toContain("embed-1");
		expect(html).not.toContain("fast-chat");
		expect(html).toContain("Show all models");
	});

	test("warns when decision.fast resolves to an active non-vision model", () => {
		const html = render(
			role({
				capability: "decision.fast",
				resolved: {
					modelId: "fast-chat",
					providerId: "provider-a",
					source: "active",
					visionCapable: false,
				},
			}),
		);
		expect(html).toContain("text-warning");
		expect(html).toContain("The resolved model is not vision-capable.");
	});

	test("does not warn when decision.fast resolves to a vision-capable model", () => {
		const html = render(
			role({
				capability: "decision.fast",
				resolved: {
					modelId: "vision-chat",
					providerId: "provider-a",
					source: "catalog",
					visionCapable: true,
				},
			}),
		);
		expect(html).not.toContain("The resolved model is not vision-capable.");
	});

	test("covers every routing role the host resolves", () => {
		const capabilities = ROLE_GROUPS.flatMap((group) =>
			group.roles.map((entry) => entry.capability),
		);
		expect(capabilities).toEqual([
			"decision.choice",
			"chat.sidechat",
			"memory.extract",
			"decision.fast",
			"embedding",
			"image.generate",
			"image.edit",
			"video.generate",
			"video.image2video",
			"audio.transcribe",
			"audio.tts",
			"audio.live_interactive",
			"media.understand",
		]);
		expect(
			ROLE_GROUPS.find((group) => group.id === "decision")?.roles.map((entry) => entry.capability),
		).toEqual(["decision.choice", "chat.sidechat", "memory.extract"]);
		expect(ROLE_GROUPS.find((group) => group.id === "device")?.title()).toBe("Device control");
		expect(
			ROLE_GROUPS.find((group) => group.id === "device")?.roles.map((entry) => entry.capability),
		).toEqual(["decision.fast"]);
	});
});
