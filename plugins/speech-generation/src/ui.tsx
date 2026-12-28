"use client";

import {
	Alert,
	Button,
	PluginConfigForm,
	PluginPage,
	PluginSection,
	StatGrid,
	definePluginUi,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { SpeechBackendConfig } from "./config.ts";
import { i18n } from "./i18n.ts";
import { SPEECH_SNAPSHOT_RPC, speechGenerationManifest } from "./manifest.ts";
import type { SpeechGenerationSnapshot } from "./rpc.ts";
import { SpeechProfilesSection } from "./ui-profiles-section.tsx";
import { SpeechSidebar } from "./ui-sidebar.tsx";
import { SpeechStreamTokensSection } from "./ui-tokens-section.tsx";

const BACKEND_PRESETS: Readonly<Record<string, SpeechBackendConfig>> = {
	fish: {
		baseUrl: "https://api.fish.audio",
		driver: "fish-audio",
		enabled: true,
		fishModel: "s3-pro",
		format: "mp3",
		id: "fish-cloud",
		name: "Fish Audio S3-Pro",
		timeoutMs: 45_000,
	},
	gptsovits: {
		baseUrl: "http://127.0.0.1:9880",
		driver: "gpt-sovits",
		enabled: true,
		format: "wav",
		id: "gptsovits-local",
		name: "Local GPT-SoVITS v2",
		sharedRefMode: "ingress-url",
		timeoutMs: 60_000,
	},
	indextts: {
		baseUrl: "http://127.0.0.1:8000",
		driver: "indextts",
		enabled: true,
		format: "wav",
		id: "indextts-local",
		name: "Local IndexTTS-2 / 2.5",
		sharedRefMode: "ingress-url",
		timeoutMs: 60_000,
	},
	siliconflow: {
		baseUrl: "https://api.siliconflow.cn/v1",
		defaultModel: "FunAudioLLM/CosyVoice2-0.5B",
		dialect: "siliconflow",
		driver: "openai-compatible",
		enabled: true,
		format: "mp3",
		id: "siliconflow-tts",
		name: "SiliconFlow CosyVoice2 / IndexTTS-2",
		timeoutMs: 45_000,
	},
};

function useSpeechSnapshot() {
	const rpc = usePluginRpc();
	const [snapshot, setSnapshot] = useState<SpeechGenerationSnapshot | null>(null);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<SpeechGenerationSnapshot>(SPEECH_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.backends)) {
				setSnapshot(next);
			}
		} catch {
			// Ignore transient load error during initial plugin mount.
		}
	}, [rpc]);

	useEffect(() => {
		void loadSnapshot();
	}, [loadSnapshot]);

	return { setSnapshot, snapshot };
}

function SpeechOverviewPanel() {
	const t = usePluginI18n();
	const { snapshot } = useSpeechSnapshot();
	const backends = snapshot?.backends ?? [];
	const profiles = snapshot?.profiles ?? [];
	const bindings = snapshot?.conversationBindings ?? [];

	const autoReplyModeLabel =
		snapshot?.autoReplyMode === "mirror-audio"
			? t.t("auto_mode_mirror_short")
			: t.t("auto_mode_off_short");

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_overview_title")}>
			<PluginSection>
				<div className="p-4">
					<StatGrid
						items={[
							{
								label: t.t("backends_heading"),
								value: backends.filter((b) => b.enabled).length,
							},
							{ label: t.t("profiles_heading"), value: profiles.length },
							{
								label: t.t("config_auto_reply_mode"),
								value: autoReplyModeLabel,
							},
							{
								label: t.t("stat_conversation_overrides"),
								value: bindings.length,
							},
						]}
					/>
				</div>
			</PluginSection>

			<PluginSection title={t.t("backends_heading")}>
				<div className="grid gap-2 p-4 sm:grid-cols-2">
					{backends.map((backend) => (
						<div
							key={backend.id}
							className="rounded-lg border border-border bg-background p-3 text-xs"
						>
							<div className="flex items-center justify-between gap-2">
								<span className="text-base font-medium">{backend.name}</span>
								{backend.driver === "model-registry" ? null : (
									<span className="rounded-sm bg-sunk px-1.5 py-0.5 font-mono text-xs">
										{backend.driver}
									</span>
								)}
							</div>
							<div className="mt-1 text-xs text-muted-foreground">
								{[
									backend.id === "host-models" ? t.t("host_models_label") : backend.id,
									backend.baseUrl,
									backend.defaultModel,
									backend.fishModel,
								]
									.filter((part): part is string => typeof part === "string" && part.length > 0)
									.join(" · ")}
							</div>
						</div>
					))}
				</div>
			</PluginSection>
		</PluginPage>
	);
}

function SpeechProfilesPanel() {
	const t = usePluginI18n();
	const { setSnapshot, snapshot } = useSpeechSnapshot();
	return (
		<PluginPage description={t.t("profiles_subheading")} title={t.t("panel_profiles_title")}>
			<SpeechProfilesSection profiles={snapshot?.profiles ?? []} onSnapshotChange={setSnapshot} />
		</PluginPage>
	);
}

function SpeechTokensPanel() {
	const t = usePluginI18n();
	const { snapshot } = useSpeechSnapshot();
	return (
		<PluginPage description={t.t("stream_tokens_subheading")} title={t.t("panel_tokens_title")}>
			<SpeechStreamTokensSection realtimeStreamPath={snapshot?.realtimeStreamWsPath ?? null} />
		</PluginPage>
	);
}

function SpeechSettingsPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const toast = usePluginToast();
	const schema = panel.plugin.configSchema ?? speechGenerationManifest.configSchema;

	const appendPreset = async (presetKey: keyof typeof BACKEND_PRESETS) => {
		const preset = BACKEND_PRESETS[presetKey];
		if (preset === undefined) return;
		const currentRaw = panel.config.value.backendsJson;
		let parsed: SpeechBackendConfig[] = [];
		if (typeof currentRaw === "string" && currentRaw.trim().length > 0) {
			try {
				const decoded: unknown = JSON.parse(currentRaw);
				if (Array.isArray(decoded)) parsed = decoded as SpeechBackendConfig[];
			} catch {
				parsed = [];
			}
		}
		if (!parsed.some((item) => item.id === preset.id)) {
			parsed = [...parsed, preset];
		}
		await panel.config.save({
			...panel.config.value,
			backendsJson: JSON.stringify(parsed, null, 2),
		});
		toast.success(t.t("saved_toast"));
	};

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_settings_title")}>
			<Alert tone="info">{t.t("config_backends_json_hint")}</Alert>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" variant="ghost" onClick={() => void appendPreset("indextts")}>
					<Plus className="size-3.5" />
					{t.t("backends_add_indextts")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => void appendPreset("gptsovits")}>
					<Plus className="size-3.5" />
					{t.t("backends_add_gptsovits")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => void appendPreset("fish")}>
					<Plus className="size-3.5" />
					{t.t("backends_add_fish")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => void appendPreset("siliconflow")}>
					<Plus className="size-3.5" />
					{t.t("backends_add_siliconflow")}
				</Button>
			</div>
			<PluginSection title={t.t("panel_settings_title")}>
				<div className="p-4">
					<PluginConfigForm
						name={t.t("plugin_name")}
						saving={panel.config.saving}
						schema={schema}
						secretKeys={panel.plugin.secretKeys}
						secretsSet={panel.config.secretsSet}
						translate={(key) => t.t(key)}
						value={panel.config.value}
						onSave={panel.config.save}
					/>
				</div>
			</PluginSection>
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "audio-lines",
	layout: "wide",
	pinnable: true,
	sidebar: {
		component: SpeechSidebar,
		mode: "custom",
	},
	surface: "workbench",
	panels: [
		{
			component: SpeechOverviewPanel,
			icon: "activity",
			id: "overview",
			title: (t) => t("panel_overview_title"),
		},
		{
			component: SpeechProfilesPanel,
			icon: "audio-lines",
			id: "profiles",
			title: (t) => t("panel_profiles_title"),
		},
		{
			component: SpeechTokensPanel,
			icon: "shield",
			id: "tokens",
			title: (t) => t("panel_tokens_title"),
		},
		{
			component: SpeechSettingsPanel,
			icon: "settings",
			id: "settings",
			rendersConfig: true,
			title: (t) => t("panel_settings_title"),
		},
	],
});
