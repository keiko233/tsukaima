"use client";

import {
	Button,
	EditorialSwitch,
	Field,
	Input,
	PluginSection,
	PreferenceRow,
	cn,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Download, Upload } from "lucide-react";
import { useState } from "react";
import { JobProgressCard } from "./ui-inspector.tsx";
import {
	clampWorkerCount,
	emitStickerDataChanged,
	type ExportRow,
	type JobProgressRow,
	rpcName,
	textareaClass,
} from "./ui-types.ts";

export function StickerLocalBundleTab(props: {
	readonly dryRun: boolean;
	readonly importConcurrency: string;
	readonly legacyProgress: JobProgressRow | null;
	readonly onDryRunChange: (value: boolean) => void;
	readonly onImported: () => Promise<void>;
	readonly semanticConcurrency: string;
}) {
	const {
		dryRun,
		importConcurrency,
		legacyProgress,
		onDryRunChange,
		onImported,
		semanticConcurrency,
	} = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [directory, setDirectory] = useState("");
	const [bundle, setBundle] = useState("");
	const [exported, setExported] = useState("");
	const [importingLegacy, setImportingLegacy] = useState<"bundle" | "dir" | "dsh" | null>(null);
	const [exporting, setExporting] = useState(false);

	const legacyBusy = importingLegacy !== null || legacyProgress?.status === "running";

	const runLegacyImport = async (kind: "bundle" | "dir" | "dsh") => {
		setImportingLegacy(kind);
		try {
			const method =
				kind === "dir"
					? "packs.importDir"
					: kind === "dsh"
						? "packs.importDsh"
						: "packs.importBundle";
			const payload =
				kind === "bundle"
					? { bundle: JSON.parse(bundle) as Record<string, unknown>, dryRun }
					: {
							directory: directory.trim(),
							dryRun,
							importConcurrency: clampWorkerCount(importConcurrency, 4),
							semanticConcurrency: clampWorkerCount(semanticConcurrency, 4),
						};
			const report = await rpc.call<{ deduped: number; items: number; missingMedia: number }>(
				rpcName(method),
				payload,
			);
			toast.success(
				t.t("import_result", {
					deduped: String(report.deduped),
					items: String(report.items),
					missing: String(report.missingMedia),
				}),
			);
			if (!dryRun) {
				emitStickerDataChanged();
				await onImported();
			}
		} catch (error) {
			toast.error(t.t("import_failed"), String(error));
		} finally {
			setImportingLegacy(null);
		}
	};

	const exportBundle = async () => {
		setExporting(true);
		try {
			const result = await rpc.call<ExportRow>(rpcName("packs.export"));
			setExported(JSON.stringify(result, null, 2));
		} catch (error) {
			toast.error(t.t("import_failed"), String(error));
		} finally {
			setExporting(false);
		}
	};

	return (
		<PluginSection description={t.t("export_hint")} title={t.t("legacy_import")}>
			<div className="space-y-3">
				<PreferenceRow label={t.t("import_dry_run")}>
					<EditorialSwitch
						ariaLabel={t.t("import_dry_run")}
						checked={dryRun}
						onCheckedChange={onDryRunChange}
					/>
				</PreferenceRow>
				<Field label={t.t("import_directory")}>
					<Input aria-label={t.t("import_directory")} value={directory} onChange={setDirectory} />
				</Field>
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={legacyBusy || directory.trim().length === 0}
						leadingIcon={<Upload />}
						loading={importingLegacy === "dir"}
						size="sm"
						onClick={() => void runLegacyImport("dir")}
					>
						{importingLegacy === "dir" ? t.t("import_running") : t.t("import_run")}
					</Button>
					<Button
						disabled={legacyBusy || directory.trim().length === 0}
						loading={importingLegacy === "dsh"}
						size="sm"
						variant="secondary"
						onClick={() => void runLegacyImport("dsh")}
					>
						{importingLegacy === "dsh" ? t.t("import_running") : t.t("import_dsh")}
					</Button>
				</div>
				<Field label={t.t("import_bundle")}>
					<textarea
						aria-label={t.t("import_bundle")}
						className={cn("min-h-24 font-mono", textareaClass)}
						value={bundle}
						onChange={(e) => setBundle(e.target.value)}
					/>
				</Field>
				<div className="flex flex-wrap gap-2">
					<Button
						disabled={legacyBusy || bundle.trim().length === 0}
						loading={importingLegacy === "bundle"}
						size="sm"
						onClick={() => void runLegacyImport("bundle")}
					>
						{importingLegacy === "bundle" ? t.t("import_running") : t.t("import_run")}
					</Button>
					<Button
						disabled={exporting}
						leadingIcon={<Download />}
						loading={exporting}
						size="sm"
						variant="secondary"
						onClick={() => void exportBundle()}
					>
						{exporting ? t.t("exporting") : t.t("export")}
					</Button>
				</div>
				{legacyProgress !== null && legacyProgress.status === "running" ? (
					<JobProgressCard job={legacyProgress} />
				) : null}
				{exported.length > 0 ? (
					<Field label={t.t("bundle_output")}>
						<textarea
							aria-label={t.t("bundle_output")}
							className={cn("min-h-40 font-mono", textareaClass)}
							readOnly
							value={exported}
						/>
					</Field>
				) : null}
			</div>
		</PluginSection>
	);
}
