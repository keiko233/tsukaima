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
	PluginSection,
	PreferenceRow,
	usePluginConfig,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Send } from "lucide-react";
import { useState } from "react";
import { JobProgressCard } from "./ui-inspector.tsx";
import {
	AUTO_MODEL_OPTION,
	clampWorkerCount,
	CUSTOM_MODEL_OPTION,
	decodeModelOption,
	emitStickerDataChanged,
	encodeModelOption,
	type JobProgressRow,
	rpcName,
	type SemanticMode,
	type SemanticModelRow,
	type TelegramAnimatedFormat,
	type TelegramImportRow,
	type TelegramVideoFormat,
} from "./ui-types.ts";

export function StickerTelegramImportTab(props: {
	readonly availableModels: readonly SemanticModelRow[];
	readonly configuredCustom: boolean;
	readonly dryRun: boolean;
	readonly importConcurrency: string;
	readonly onDryRunChange: (value: boolean) => void;
	readonly onImportConcurrencyChange: (value: string) => void;
	readonly onImported: () => Promise<void>;
	readonly onSemanticConcurrencyChange: (value: string) => void;
	readonly semanticConcurrency: string;
	readonly telegramProgress: JobProgressRow | null;
}) {
	const {
		availableModels,
		configuredCustom,
		dryRun,
		importConcurrency,
		onDryRunChange,
		onImportConcurrencyChange,
		onImported,
		onSemanticConcurrencyChange,
		semanticConcurrency,
		telegramProgress,
	} = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const config = usePluginConfig();
	const toast = usePluginToast();

	const configMode = typeof config.value.semanticMode === "string" ? config.value.semanticMode : "";
	const configProviderId =
		typeof config.value.semanticProviderId === "string" ? config.value.semanticProviderId : "";
	const configModelId =
		typeof config.value.semanticModel === "string" ? config.value.semanticModel : "";

	const [telegramUrl, setTelegramUrl] = useState("");
	const [telegramAnimated, setTelegramAnimated] = useState(true);
	const [telegramAnimatedFormat, setTelegramAnimatedFormat] =
		useState<TelegramAnimatedFormat>("gif");
	const [telegramVideoFormat, setTelegramVideoFormat] = useState<TelegramVideoFormat>("gif");
	const [backgroundSemantic, setBackgroundSemantic] = useState(false);
	const [semanticMode, setSemanticMode] = useState<SemanticMode>(
		configMode === "heuristic" || configMode === "auto" || configMode === "vision"
			? configMode
			: "auto",
	);
	const [selectedModelChoice, setSelectedModelChoice] = useState<string>(() =>
		encodeModelOption(configProviderId, configModelId),
	);
	const [importingTelegram, setImportingTelegram] = useState(false);
	const [telegramReport, setTelegramReport] = useState<TelegramImportRow | null>(null);
	const [telegramError, setTelegramError] = useState<string | null>(null);

	const telegramBusy = importingTelegram || telegramProgress?.status === "running";

	const importTelegram = async () => {
		setTelegramReport(null);
		setTelegramError(null);
		setImportingTelegram(true);
		const modelSelection = decodeModelOption(selectedModelChoice);
		try {
			const report = await rpc.call<TelegramImportRow>(rpcName("telegram.import"), {
				animatedFormat: telegramAnimatedFormat,
				backgroundSemantic,
				dryRun,
				importConcurrency: clampWorkerCount(importConcurrency, 4),
				includeAnimated: telegramAnimated,
				semanticConcurrency: clampWorkerCount(semanticConcurrency, 4),
				semanticMode,
				...(modelSelection === null
					? {}
					: {
							semanticModel: modelSelection.modelId,
							semanticProviderId: modelSelection.providerId,
						}),
				url: telegramUrl.trim(),
				videoFormat: telegramVideoFormat,
			});
			setTelegramReport(report);
			toast.success(
				t.t("telegram_import_result", {
					classified: String(report.classified),
					items: String(report.items),
					skipped: String(report.skipped),
					title: report.title,
				}),
			);
			if (!dryRun) {
				emitStickerDataChanged();
				await onImported();
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setTelegramError(message);
			toast.error(t.t("telegram_import_failed"), message);
		} finally {
			setImportingTelegram(false);
		}
	};

	return (
		<PluginSection description={t.t("telegram_hint")} title={t.t("telegram_import")}>
			<div className="space-y-3">
				<Field label={t.t("telegram_url")}>
					<Input
						aria-label={t.t("telegram_url")}
						placeholder={t.t("telegram_url_placeholder")}
						value={telegramUrl}
						onChange={setTelegramUrl}
					/>
				</Field>
				<PreferenceRow label={t.t("import_dry_run")}>
					<Switch
						aria-label={t.t("import_dry_run")}
						checked={dryRun}
						onCheckedChange={onDryRunChange}
					/>
				</PreferenceRow>
				<PreferenceRow label={t.t("telegram_include_animated")}>
					<Switch
						aria-label={t.t("telegram_include_animated")}
						checked={telegramAnimated}
						onCheckedChange={setTelegramAnimated}
					/>
				</PreferenceRow>
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label={t.t("telegram_animated_format")}>
						<Select value={telegramAnimatedFormat} onValueChange={(value) => setTelegramAnimatedFormat(value as TelegramAnimatedFormat)}>
							<SelectTrigger aria-label={t.t("telegram_animated_format")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("telegram_animated_gif"), value: "gif" },
								{ label: t.t("telegram_animated_thumbnail"), value: "thumbnail" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Field label={t.t("telegram_video_format")}>
						<Select value={telegramVideoFormat} onValueChange={(value) => setTelegramVideoFormat(value as TelegramVideoFormat)}>
							<SelectTrigger aria-label={t.t("telegram_video_format")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("telegram_video_gif"), value: "gif" },
								{ label: t.t("telegram_video_thumbnail"), value: "thumbnail" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Field label={t.t("semantic_mode")}>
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
					</Field>
					<Field label={t.t("semantic_model")}>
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
												label: t.t("semantic_model_custom", {
													model: configModelId || "custom",
												}),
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
					</Field>
					<Field label={t.t("import_concurrency")}>
						<Input
							aria-label={t.t("import_concurrency")}
							max={16}
							min={1}
							type="number"
							value={importConcurrency}
							onChange={onImportConcurrencyChange}
						/>
					</Field>
					<Field label={t.t("semantic_concurrency")}>
						<Input
							aria-label={t.t("semantic_concurrency")}
							max={16}
							min={1}
							type="number"
							value={semanticConcurrency}
							onChange={onSemanticConcurrencyChange}
						/>
					</Field>
				</div>
				<PreferenceRow label={t.t("telegram_background_semantic")}>
					<Switch
						aria-label={t.t("telegram_background_semantic")}
						checked={backgroundSemantic}
						onCheckedChange={setBackgroundSemantic}
					/>
				</PreferenceRow>
				<Button
					disabled={telegramBusy || telegramUrl.trim().length === 0}
					leadingIcon={<Send />}
					loading={telegramBusy}
					size="sm"
					onClick={() => void importTelegram()}
				>
					{telegramBusy ? t.t("telegram_importing") : t.t("telegram_import_run")}
				</Button>
				{telegramProgress !== null && telegramProgress.status === "running" ? (
					<JobProgressCard job={telegramProgress} />
				) : null}
				{telegramError !== null ? <Alert tone="danger">{telegramError}</Alert> : null}
				{telegramReport !== null ? (
					<Alert tone={telegramReport.warnings.length > 0 ? "warning" : "info"}>
						{t.t("telegram_import_result", {
							classified: String(telegramReport.classified),
							items: String(telegramReport.items),
							skipped: String(telegramReport.skipped),
							title: telegramReport.title,
						})}
					</Alert>
				) : null}
			</div>
		</PluginSection>
	);
}
