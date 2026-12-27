"use client";

import {
	Alert,
	Button,
	Switch,
	Field,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Input,
	PluginPage,
	PluginSection,
	PreferenceRow,
	cn,
	usePluginConfig,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Save, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DEFAULT_STICKER_DECISION_PROMPT, STICKER_DECISION_PROMPT_MAX_CHARS } from "./prompt.ts";
import { JobProgressCard } from "./ui-inspector.tsx";
import {
	AUTO_MODEL_OPTION,
	CUSTOM_MODEL_OPTION,
	decodeModelOption,
	encodeModelOption,
	type JobProgressRow,
	type PackRow,
	type ProgressResponse,
	type ReclassifyRow,
	rpcName,
	type SemanticMode,
	type SemanticModelRow,
	type SemanticModelsResponse,
	textareaClass,
} from "./ui-types.ts";

export function StickerSettingsPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const config = usePluginConfig();
	const toast = usePluginToast();

	const tokenConfigured = Boolean(config.value.telegramBotToken);
	const configMode = typeof config.value.semanticMode === "string" ? config.value.semanticMode : "";
	const configProviderId =
		typeof config.value.semanticProviderId === "string" ? config.value.semanticProviderId : "";
	const configModelId =
		typeof config.value.semanticModel === "string" ? config.value.semanticModel : "";
	const configPromptEnabled = config.value.promptEnabled !== false;
	const configPromptText =
		typeof config.value.promptText === "string" ? config.value.promptText : "";

	const [botToken, setBotToken] = useState("");
	const [savingToken, setSavingToken] = useState(false);
	const [semanticMode, setSemanticMode] = useState<SemanticMode>(
		configMode === "heuristic" || configMode === "auto" || configMode === "vision"
			? configMode
			: "auto",
	);
	const [availableModels, setAvailableModels] = useState<readonly SemanticModelRow[]>([]);
	const [configuredCustom, setConfiguredCustom] = useState(false);
	const [selectedModelChoice, setSelectedModelChoice] = useState<string>(() =>
		encodeModelOption(configProviderId, configModelId),
	);
	const [savingModel, setSavingModel] = useState(false);
	const [packs, setPacks] = useState<readonly PackRow[]>([]);
	const [reclassifyPackId, setReclassifyPackId] = useState("");
	const [reclassifying, setReclassifying] = useState(false);
	const [reclassifySummary, setReclassifySummary] = useState<ReclassifyRow | null>(null);
	const [reclassifyJob, setReclassifyJob] = useState<JobProgressRow | null>(null);
	const [promptEnabled, setPromptEnabled] = useState(configPromptEnabled);
	const [promptText, setPromptText] = useState(configPromptText);
	const [savingPrompt, setSavingPrompt] = useState(false);

	const loadData = useCallback(async () => {
		try {
			const [packResult, modelsResult] = await Promise.all([
				rpc.call<{ packs: readonly PackRow[] }>(rpcName("packs.list")),
				rpc
					.call<SemanticModelsResponse>(rpcName("semantic.models"))
					.catch(() => ({ configuredCustom: false, models: [] as readonly SemanticModelRow[] })),
			]);
			const nextPacks = packResult.packs ?? [];
			setPacks(nextPacks);
			setAvailableModels(modelsResult.models ?? []);
			setConfiguredCustom(modelsResult.configuredCustom === true);
			setReclassifyPackId((current) =>
				nextPacks.some((pack) => pack.id === current) ? current : (nextPacks[0]?.id ?? ""),
			);
		} catch {
			// Ignore initial background load failure.
		}
	}, [rpc]);

	useEffect(() => {
		void loadData();
	}, [loadData]);

	useEffect(() => {
		if (configMode === "heuristic" || configMode === "auto" || configMode === "vision") {
			setSemanticMode(configMode);
		}
		if (configProviderId.length > 0 && configModelId.length > 0) {
			setSelectedModelChoice(encodeModelOption(configProviderId, configModelId));
		} else if (configModelId.length > 0) {
			const matched = availableModels.find((c) => c.id === configModelId);
			if (matched !== undefined && !configuredCustom) {
				setSelectedModelChoice(encodeModelOption(matched.providerId, matched.id));
			} else if (configuredCustom) {
				setSelectedModelChoice(CUSTOM_MODEL_OPTION);
			}
		}
	}, [availableModels, configMode, configModelId, configProviderId, configuredCustom]);

	useEffect(() => {
		setPromptEnabled(configPromptEnabled);
		setPromptText(configPromptText);
	}, [configPromptEnabled, configPromptText]);

	useEffect(() => {
		if (!reclassifying) return;
		let cancelled = false;
		const timer = setInterval(() => {
			void rpc
				.call<ProgressResponse>(rpcName("progress"))
				.then((result) => {
					if (cancelled) return;
					const jobs = result.jobs ?? (result.active === null ? [] : [result.active]);
					const match = jobs.find((job) => job.kind === "semantic.reclassify") ?? null;
					setReclassifyJob(match);
				})
				.catch(() => {});
		}, 400);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [reclassifying, rpc]);

	const saveToken = async () => {
		const trimmed = botToken.trim();
		if (trimmed.length === 0) return;
		setSavingToken(true);
		try {
			await config.save({ telegramBotToken: trimmed });
			setBotToken("");
			toast.success(t.t("telegram_token_saved"));
		} catch (error) {
			toast.error(t.t("telegram_token_failed"), String(error));
		} finally {
			setSavingToken(false);
		}
	};

	const clearToken = async () => {
		setSavingToken(true);
		try {
			await config.save({ telegramBotToken: null });
			setBotToken("");
			toast.success(t.t("telegram_token_cleared"));
		} catch (error) {
			toast.error(t.t("telegram_token_failed"), String(error));
		} finally {
			setSavingToken(false);
		}
	};

	const saveModelSettings = async () => {
		setSavingModel(true);
		try {
			const decoded = decodeModelOption(selectedModelChoice);
			await config.save({
				semanticMode,
				...(selectedModelChoice === CUSTOM_MODEL_OPTION
					? {}
					: {
							semanticModel: decoded === null ? null : decoded.modelId,
							semanticProviderId: decoded === null ? null : decoded.providerId,
						}),
			});
			toast.success(t.t("semantic_model_saved"));
		} catch (error) {
			toast.error(t.t("semantic_model_save_failed"), String(error));
		} finally {
			setSavingModel(false);
		}
	};

	const reclassify = async () => {
		if (reclassifyPackId.length === 0) return;
		setReclassifying(true);
		setReclassifySummary(null);
		const decoded = decodeModelOption(selectedModelChoice);
		try {
			const report = await rpc.call<ReclassifyRow>(rpcName("semantic.reclassify"), {
				packId: reclassifyPackId,
				semanticMode,
				...(decoded === null
					? {}
					: { semanticModel: decoded.modelId, semanticProviderId: decoded.providerId }),
			});
			setReclassifySummary(report);
			toast.success(t.t("semantic_reclassify_success"));
		} catch (error) {
			toast.error(t.t("semantic_reclassify_failed"), String(error));
		} finally {
			setReclassifying(false);
		}
	};

	const savePromptSettings = async () => {
		setSavingPrompt(true);
		try {
			const trimmed = promptText.trim();
			await config.save({
				promptEnabled,
				promptText: trimmed.length > 0 ? trimmed : null,
			});
			toast.success(t.t("prompt_saved"));
		} catch (error) {
			toast.error(t.t("prompt_save_failed"), String(error));
		} finally {
			setSavingPrompt(false);
		}
	};

	return (
		<PluginPage description={t.t("settings_description")} title={t.t("panel_settings")}>
			<PluginSection
				description={t.t("telegram_credentials_hint")}
				title={t.t("telegram_credentials")}
			>
				<div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
					<Field label={t.t("telegram_bot_token")}>
						<Input
							aria-label={t.t("telegram_bot_token")}
							placeholder={
								tokenConfigured
									? t.t("telegram_token_placeholder_configured")
									: t.t("telegram_token_placeholder_unset")
							}
							type="password"
							value={botToken}
							onChange={setBotToken}
						/>
					</Field>
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={savingToken || botToken.trim().length === 0}
							leadingIcon={<Save />}
							loading={savingToken}
							size="sm"
							onClick={() => void saveToken()}
						>
							{t.t("telegram_token_save")}
						</Button>
						<Button
							disabled={savingToken || !tokenConfigured}
							loading={savingToken}
							size="sm"
							variant="ghost"
							onClick={() => void clearToken()}
						>
							{t.t("telegram_token_clear")}
						</Button>
					</div>
				</div>
				<div className="mt-2 text-xs text-muted-foreground">
					{tokenConfigured
						? t.t("telegram_token_status_configured")
						: t.t("telegram_token_status_unset")}
				</div>
			</PluginSection>

			<PluginSection description={t.t("semantic_hint")} title={t.t("semantic")}>
				<div className="space-y-3">
					<PreferenceRow label={t.t("semantic_mode")}>
						<Select value={semanticMode} onValueChange={(value) => setSemanticMode(value as SemanticMode)}>
							<SelectTrigger aria-label={t.t("semantic_mode")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("semantic_mode_heuristic"), value: "heuristic" },
								{ label: t.t("semantic_mode_auto"), value: "auto" },
								{ label: t.t("semantic_mode_vision"), value: "vision" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</PreferenceRow>
					<PreferenceRow label={t.t("semantic_model")}>
						<Select value={selectedModelChoice} onValueChange={setSelectedModelChoice}>
							<SelectTrigger aria-label={t.t("semantic_model")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("semantic_model_auto"), value: AUTO_MODEL_OPTION },
								...(configuredCustom
									? [
											{
												label: t.t("semantic_model_custom", { model: configModelId || "custom" }),
												value: CUSTOM_MODEL_OPTION,
											},
										]
									: []),
								...availableModels.map((model) => ({
									label: `${model.name} (${model.providerId} · ${
										model.supportsImage
											? t.t("semantic_model_vision_tag")
											: t.t("semantic_model_text_tag")
									})`,
									value: encodeModelOption(model.providerId, model.id),
								})),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</PreferenceRow>
					{availableModels.length === 0 && !configuredCustom ? (
						<div className="text-xs text-muted-foreground">{t.t("semantic_models_empty")}</div>
					) : null}
					<Button
						disabled={savingModel}
						leadingIcon={<Save />}
						loading={savingModel}
						size="sm"
						variant="secondary"
						onClick={() => void saveModelSettings()}
					>
						{t.t("semantic_model_save")}
					</Button>
					<PreferenceRow label={t.t("semantic_pack")}>
						<Select value={reclassifyPackId} onValueChange={setReclassifyPackId}>
							<SelectTrigger aria-label={t.t("semantic_pack")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{(packs.map((pack) => ({ label: pack.name, value: pack.id }))).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</PreferenceRow>
					<Button
						disabled={reclassifying || reclassifyPackId.length === 0}
						leadingIcon={<Sparkles />}
						loading={reclassifying}
						size="sm"
						variant="secondary"
						onClick={() => void reclassify()}
					>
						{reclassifying ? t.t("semantic_reclassifying") : t.t("semantic_reclassify")}
					</Button>
					{reclassifyJob !== null && reclassifyJob.status === "running" ? (
						<JobProgressCard job={reclassifyJob} />
					) : null}
					{reclassifySummary !== null ? (
						<Alert tone="info">
							{t.t("semantic_reclassify_result", {
								skipped: String(reclassifySummary.skipped),
								updated: String(reclassifySummary.updated),
							})}
						</Alert>
					) : null}
				</div>
			</PluginSection>

			<PluginSection description={t.t("prompt_hint")} title={t.t("prompt_section")}>
				<div className="space-y-3">
					<PreferenceRow label={t.t("prompt_enabled")}>
						<Switch
							aria-label={t.t("prompt_enabled")}
							checked={promptEnabled}
							onCheckedChange={setPromptEnabled}
						/>
					</PreferenceRow>
					<Field label={t.t("prompt_text")}>
						<textarea
							aria-label={t.t("prompt_text")}
							className={cn("min-h-24", textareaClass)}
							disabled={!promptEnabled}
							maxLength={STICKER_DECISION_PROMPT_MAX_CHARS}
							placeholder={DEFAULT_STICKER_DECISION_PROMPT}
							value={promptText}
							onChange={(e) => setPromptText(e.target.value)}
						/>
					</Field>
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={savingPrompt}
							leadingIcon={<Save />}
							loading={savingPrompt}
							size="sm"
							variant="secondary"
							onClick={() => void savePromptSettings()}
						>
							{t.t("prompt_save")}
						</Button>
						{promptText.trim().length > 0 ? (
							<Button
								disabled={savingPrompt}
								size="sm"
								variant="ghost"
								onClick={() => setPromptText("")}
							>
								{t.t("prompt_reset")}
							</Button>
						) : null}
					</div>
				</div>
			</PluginSection>
		</PluginPage>
	);
}
