"use client";

import {
	PluginPage,
	cn,
	usePluginConfig,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
} from "@tsukaima/sdk/ui";
import { useCallback, useEffect, useState } from "react";
import { StickerLocalBundleTab } from "./ui-import-local.tsx";
import { StickerQqStealTab, StickerUrlImportTab } from "./ui-import-sources.tsx";
import { StickerTelegramImportTab } from "./ui-import-telegram.tsx";
import {
	type JobKind,
	type JobProgressRow,
	type PackRow,
	type ProgressResponse,
	rpcName,
	type SemanticModelRow,
	type SemanticModelsResponse,
} from "./ui-types.ts";

type ImportTab = "local" | "qq" | "telegram" | "url";

function isImportTab(value: string | undefined): value is ImportTab {
	return value === "telegram" || value === "url" || value === "qq" || value === "local";
}

export function StickerImportPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const config = usePluginConfig();
	const navigation = usePluginNavigation();

	const initialTab: ImportTab = isImportTab(navigation.subView) ? navigation.subView : "telegram";
	const [activeTab, setActiveTab] = useState<ImportTab>(initialTab);
	const [packs, setPacks] = useState<readonly PackRow[]>([]);
	const [availableModels, setAvailableModels] = useState<readonly SemanticModelRow[]>([]);
	const [configuredCustom, setConfiguredCustom] = useState(false);
	const [jobs, setJobs] = useState<readonly JobProgressRow[]>([]);
	const [dryRun, setDryRun] = useState(true);

	const configImportConcurrency =
		typeof config.value.importConcurrency === "number" ? config.value.importConcurrency : 4;
	const configSemanticConcurrency =
		typeof config.value.semanticConcurrency === "number" ? config.value.semanticConcurrency : 4;
	const [importConcurrency, setImportConcurrency] = useState(String(configImportConcurrency));
	const [semanticConcurrency, setSemanticConcurrency] = useState(String(configSemanticConcurrency));

	useEffect(() => {
		if (isImportTab(navigation.subView)) {
			setActiveTab(navigation.subView);
		}
	}, [navigation.subView]);

	const loadMeta = useCallback(async () => {
		try {
			const [packResult, modelsResult, progressResult] = await Promise.all([
				rpc.call<{ packs: readonly PackRow[] }>(rpcName("packs.list")),
				rpc
					.call<SemanticModelsResponse>(rpcName("semantic.models"))
					.catch(() => ({ configuredCustom: false, models: [] as readonly SemanticModelRow[] })),
				rpc.call<ProgressResponse>(rpcName("progress")).catch(() => ({ active: null, jobs: [] })),
			]);
			setPacks(packResult.packs ?? []);
			setAvailableModels(modelsResult.models ?? []);
			setConfiguredCustom(modelsResult.configuredCustom === true);
			setJobs(
				progressResult.jobs ?? (progressResult.active === null ? [] : [progressResult.active]),
			);
		} catch {
			// Individual actions surface their own error feedback.
		}
	}, [rpc]);

	useEffect(() => {
		void loadMeta();
	}, [loadMeta]);

	const hasRunningJob = jobs.some((job) => job.status === "running");

	useEffect(() => {
		if (!hasRunningJob) return;
		let cancelled = false;
		const timer = setInterval(() => {
			void rpc
				.call<ProgressResponse>(rpcName("progress"))
				.then((result) => {
					if (cancelled) return;
					setJobs(result.jobs ?? (result.active === null ? [] : [result.active]));
				})
				.catch(() => {});
		}, 400);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [hasRunningJob, rpc]);

	const latestJob = (kinds: readonly JobKind[]) => {
		const matching = jobs.filter((job) => kinds.includes(job.kind));
		return matching.find((job) => job.status === "running") ?? matching[0] ?? null;
	};

	return (
		<PluginPage description={t.t("import_description")} title={t.t("panel_import")}>
			<div className="flex flex-wrap gap-1 border-b border-border pb-2">
				{(["telegram", "url", "qq", "local"] as const).map((tab) => (
					<button
						key={tab}
						type="button"
						className={cn(
							"px-3 py-1.5 text-[12px] font-medium transition-colors",
							activeTab === tab
								? "bg-foreground text-background"
								: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
						)}
						onClick={() => setActiveTab(tab)}
					>
						{t.t(`import_tab_${tab}`)}
					</button>
				))}
			</div>

			{activeTab === "telegram" ? (
				<StickerTelegramImportTab
					availableModels={availableModels}
					configuredCustom={configuredCustom}
					dryRun={dryRun}
					importConcurrency={importConcurrency}
					semanticConcurrency={semanticConcurrency}
					telegramProgress={latestJob(["telegram.import"])}
					onDryRunChange={setDryRun}
					onImportConcurrencyChange={setImportConcurrency}
					onImported={loadMeta}
					onSemanticConcurrencyChange={setSemanticConcurrency}
				/>
			) : null}

			{activeTab === "url" ? <StickerUrlImportTab packs={packs} onImported={loadMeta} /> : null}

			{activeTab === "qq" ? <StickerQqStealTab packs={packs} onImported={loadMeta} /> : null}

			{activeTab === "local" ? (
				<StickerLocalBundleTab
					dryRun={dryRun}
					importConcurrency={importConcurrency}
					legacyProgress={latestJob(["packs.importDir", "packs.importBundle", "packs.importDsh"])}
					semanticConcurrency={semanticConcurrency}
					onDryRunChange={setDryRun}
					onImported={loadMeta}
				/>
			) : null}
		</PluginPage>
	);
}
