import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk/model-capabilities";
import {
	acpModelCapabilities,
	acpProviderIdForProfile,
	createAcpModel,
	createPresetProfile,
	inferAcpModelDefaults,
	readAcpProfiles,
	resolveAcpProfiles,
	syncAcpModels,
	toAcpPluginModelDescriptor,
} from "./config.ts";
import { acpManifest } from "./manifest.ts";

describe("acp config and presets", () => {
	test("builds preset profiles for antigravity, codex, claude-code, and custom", () => {
		const agy = createPresetProfile("antigravity");
		expect(agy.command).toBe("agy");
		expect(agy.args).toEqual(["acp", "--stdio"]);
		expect(agy.supportsImageGeneration).toBe(true);
		expect(agy.supportsVideoGeneration).toBe(true);
		expect(agy.models[0]?.id).toBe("gemini-4-hydrogen-high");
		expect(agy.models[0]?.defaultReasoningLevel).toBe("high");
		expect(agy.models[0]?.enabled).toBe(true);

		const codex = createPresetProfile("codex");
		expect(codex.command).toBe("codex-acp");
		expect(codex.supportsImageGeneration).toBe(true);
		expect(codex.supportsVideoGeneration).toBe(false);

		const claude = createPresetProfile("claude-code");
		expect(claude.command).toBe("claude-agent-acp");
		expect(claude.supportsImageGeneration).toBe(false);

		const custom = createPresetProfile("custom", { command: "my-acp", id: "my-cli" });
		expect(custom.id).toBe("my-cli");
		expect(custom.command).toBe("my-acp");
	});

	test("merges secret env values without leaking into manifest public keys", () => {
		expect(acpManifest.secretKeys).toEqual(["profileEnvSecrets"]);
		const raw = {
			profileEnvSecrets: {
				codex: { OPENAI_API_KEY: "sk-secret" },
			},
			profiles: [
				{
					command: "codex-acp",
					enabled: true,
					env: { CODEX_SANDBOX: "read-only" },
					id: "codex",
					models: [{ enabled: true, id: "gpt-5.4", supportsImageGeneration: true }],
					preset: "codex",
					supportsImageGeneration: true,
				},
				{
					command: "claude-agent-acp",
					enabled: false,
					id: "disabled-claude",
					models: [{ enabled: true, id: "claude-sonnet-4-5" }],
					preset: "claude-code",
				},
			],
		};

		const all = readAcpProfiles(raw);
		expect(all).toHaveLength(2);
		expect(all[0]?.env).toEqual({
			CODEX_SANDBOX: "read-only",
			OPENAI_API_KEY: "sk-secret",
		});

		const resolved = resolveAcpProfiles(raw);
		expect(resolved).toHaveLength(1);
		expect(resolved[0]?.providerId).toBe(acpProviderIdForProfile("codex"));
	});

	test("computes capability tags and descriptors for chat and media-only profiles", () => {
		const model = createAcpModel("veo-3", {
			enabled: true,
			supportsImage: true,
			supportsImageGeneration: true,
			supportsReasoning: true,
			supportsSidechat: true,
			supportsTools: true,
			supportsVideoGeneration: true,
		});
		const chatCaps = acpModelCapabilities(model, {
			enableAsModelProvider: true,
			supportsImageGeneration: true,
			supportsVideoGeneration: true,
		});
		expect(chatCaps).toContain(MODEL_CAPABILITIES.basicChat);
		expect(chatCaps).toContain(MODEL_CAPABILITIES.imageGenerate);
		expect(chatCaps).toContain(MODEL_CAPABILITIES.videoGenerate);
		expect(chatCaps).toContain(MODEL_CAPABILITIES.videoImageToVideo);
		expect(chatCaps).toContain(MODEL_CAPABILITIES.decisionChoice);

		const mediaOnlyDescriptor = toAcpPluginModelDescriptor(model, {
			enableAsModelProvider: false,
			supportsImageGeneration: true,
			supportsVideoGeneration: true,
		});
		expect(mediaOnlyDescriptor.capabilities).not.toContain(MODEL_CAPABILITIES.basicChat);
		expect(mediaOnlyDescriptor.capabilities).not.toContain(MODEL_CAPABILITIES.toolUse);
		expect(mediaOnlyDescriptor.output).toEqual(["text", "image", "video"]);
	});
});

describe("acp model capability inference", () => {
	test("never leaves a probed model with only supportsTools", () => {
		const model = inferAcpModelDefaults({ id: "gemini-4-hydrogen-high" }, {}, "antigravity");
		expect(model).toMatchObject({
			supportsImage: true,
			supportsImageGeneration: true,
			supportsReasoning: true,
			supportsTools: true,
			supportsVideoGeneration: true,
		});
		expect(model.reasoningLevels.length).toBeGreaterThan(0);
	});

	test("reads prompt capabilities and input modalities from the probe", () => {
		const model = inferAcpModelDefaults(
			{
				contextWindow: 400_000,
				id: "agent/model-a",
				inputModalities: ["text", "image", "audio", "video"],
				maxOutputTokens: 65_536,
			},
			{ promptCapabilities: { audio: true, image: true, video: true } },
		);
		expect(model).toMatchObject({
			contextWindow: 400_000,
			maxOutputTokens: 65_536,
			supportsAudio: true,
			supportsImage: true,
			supportsVideoInput: true,
		});
		expect(acpModelCapabilities(model)).toContain(MODEL_CAPABILITIES.videoInput);
	});

	test("reads reasoning levels and the default effort from config options", () => {
		const model = inferAcpModelDefaults(
			{ id: "agent/model-b" },
			{
				configOptions: [
					{
						currentValue: "high",
						id: "reasoning_effort",
						name: "Reasoning effort",
						options: [
							{ name: "Low", value: "low" },
							{ name: "Medium", value: "medium" },
							{ name: "High", value: "high" },
						],
					},
				],
			},
		);
		expect(model).toMatchObject({
			defaultReasoningLevel: "high",
			reasoningLevels: ["low", "medium", "high"],
			supportsReasoning: true,
		});
	});

	test("falls back to id and description heuristics", () => {
		expect(inferAcpModelDefaults({ id: "claude-opus-4-5" })).toMatchObject({
			supportsImage: true,
			supportsReasoning: true,
		});
		expect(
			inferAcpModelDefaults({ description: "A vision-capable assistant", id: "agent/unnamed" }),
		).toMatchObject({ supportsImage: true });
		expect(inferAcpModelDefaults({ id: "gpt-5.4" })).toMatchObject({ supportsReasoning: true });
	});

	test("carries upstream capability tags verbatim", () => {
		const model = inferAcpModelDefaults({
			capabilities: ["image.generate", "tools", "vision"],
			id: "agent/model-c",
		});
		expect(model.capabilities).toEqual(["image.generate", "tools", "vision"]);
		expect(model).toMatchObject({
			supportsImage: true,
			supportsImageGeneration: true,
			supportsTools: true,
		});
	});
});

describe("strict ACP model sync", () => {
	test("removes models the agent no longer returns", () => {
		const existing = [
			createAcpModel("kept", { enabled: true }),
			createAcpModel("gone", { enabled: true }),
		];
		const synced = syncAcpModels(existing, {
			models: [{ id: "kept" }, { id: "brand-new" }],
		});
		expect(synced.models.map((model) => model.id)).toEqual(["kept", "brand-new"]);
		expect(synced).toMatchObject({ addedCount: 1, removedCount: 1 });
		expect(synced.models[0]?.enabled).toBe(true);
		expect(synced.models[1]?.enabled).toBe(true);
	});

	test("keeps user overrides while refreshing upstream capabilities", () => {
		const existing = [
			createAcpModel("kept", {
				capabilities: ["coding"],
				enabled: false,
				supportsSidechat: true,
				supportsTools: false,
			}),
		];
		const synced = syncAcpModels(
			existing,
			{
				models: [
					{
						contextWindow: 1_000_000,
						id: "kept",
						inputModalities: ["text", "image"],
						maxOutputTokens: 65_536,
						name: "Renamed",
					},
				],
			},
			undefined,
			{ promptCapabilities: { image: true } },
		);
		expect(synced.models[0]).toMatchObject({
			capabilities: ["coding"],
			contextWindow: 1_000_000,
			enabled: false,
			maxOutputTokens: 65_536,
			name: "Renamed",
			supportsImage: true,
			supportsSidechat: true,
			supportsTools: true,
		});
	});
});
