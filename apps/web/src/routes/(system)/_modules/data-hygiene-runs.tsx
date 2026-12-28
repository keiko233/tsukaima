"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { RefreshCw, Sparkles, Wrench } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type {
	DataHygieneDeterministicInput,
	DataHygieneDeterministicPassResult,
	DataHygieneScope,
	DataHygieneSpawnInput,
	DataHygieneSpawnOutput,
} from "@tsukaima/contracts";
import { Button, ConfirmDialog, SelectItem, SettingsGroup, Textarea } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	SelectSetting,
	SpawnNotice,
	ToggleSetting,
	formatAmount,
	scopeLabel,
} from "./data-hygiene-shared";

function DeterministicSummary({ result }: { result: DataHygieneDeterministicPassResult }) {
	const keys: (keyof DataHygieneDeterministicPassResult)[] = [
		"expiredStaleMemories",
		"embeddedMemories",
		"missingStickerSemantics",
		"stickerExpiredSendTokensDeleted",
		"runtimeAuditLogsDeleted",
		"runtimePluginTasksDeleted",
		"runtimeScheduleOccurrencesDeleted",
	];
	const total = keys.reduce((sum, key) => sum + result[key], 0);
	return (
		<span>
			{total === 0
				? m.hygiene_deterministic_nothing()
				: m.hygiene_deterministic_summary({
						audit: formatAmount(result.runtimeAuditLogsDeleted),
						embeddings: formatAmount(result.embeddedMemories),
						memories: formatAmount(result.expiredStaleMemories),
						plugins: formatAmount(result.runtimePluginTasksDeleted),
						schedule: formatAmount(result.runtimeScheduleOccurrencesDeleted),
						stickers: formatAmount(result.missingStickerSemantics),
						tokens: formatAmount(result.stickerExpiredSendTokensDeleted),
					})}
		</span>
	);
}

export function HygieneRunsSection({ initialDryRunDefault }: { initialDryRunDefault: boolean }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [scope, setScope] = useState<DataHygieneScope>("all");
	const [dryRun, setDryRun] = useState(initialDryRunDefault);
	const [force, setForce] = useState(false);
	const [instructions, setInstructions] = useState("");
	const [confirmClean, setConfirmClean] = useState(false);
	const [lastSpawn, setLastSpawn] = useState<DataHygieneSpawnOutput | null>(null);
	const id = useId();
	const invalidate = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		]);
	};
	const check = useMutation(
		orpc.admin.hygiene.check.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_check_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.hygiene_check_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const deterministic = useMutation(
		orpc.admin.hygiene.runDeterministic.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_deterministic_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				setConfirmClean(false);
				toast.success(m.hygiene_deterministic_saved(), {
					description: <DeterministicSummary result={result} />,
				});
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const spawn = useMutation(
		orpc.admin.hygiene.spawn.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_spawn_failed(), { description: errorMessage(error) }),
			onSuccess: async (output) => {
				setLastSpawn(output);
				toast.success(output.dryRun ? m.hygiene_spawned_dry_run() : m.hygiene_spawned(), {
					description: <SpawnNotice output={output} />,
				});
				await invalidate();
			},
		}),
	);
	const spawnInput = useMemo((): DataHygieneSpawnInput => {
		const trimmed = instructions.trim();
		return {
			dryRun,
			force,
			scope,
			...(trimmed.length === 0 ? {} : { instructions: trimmed }),
		};
	}, [dryRun, force, instructions, scope]);
	const deterministicInput = useMemo((): DataHygieneDeterministicInput => ({ scope }), [scope]);
	return (
		<div className="flex flex-col gap-3">
			<SettingsGroup title={m.hygiene_runs_title()}>
				<SelectSetting
					id={`${id}-scope`}
					label={m.hygiene_scope_label()}
					value={scope}
					onChange={setScope}
				>
					<SelectItem value="all">{m.hygiene_scope_all()}</SelectItem>
					<SelectItem value="memory">{m.hygiene_scope_memory()}</SelectItem>
					<SelectItem value="sticker">{m.hygiene_scope_sticker()}</SelectItem>
					<SelectItem value="runtime">{m.hygiene_scope_runtime()}</SelectItem>
				</SelectSetting>
				<ToggleSetting
					checked={dryRun}
					id={`${id}-dry-run`}
					label={m.hygiene_dry_run()}
					onChange={setDryRun}
				/>
				<ToggleSetting
					checked={force}
					id={`${id}-force`}
					label={m.hygiene_force()}
					onChange={setForce}
				/>
				<div className="border-t border-border px-4 py-3">
					<label className="text-sm font-medium text-ink" htmlFor={`${id}-instructions`}>
						{m.hygiene_instructions_label()}
					</label>
					<Textarea
						id={`${id}-instructions`}
						rows={3}
						autoGrow={{ maxRows: 10 }}
						maxLength={4_000}
						placeholder={m.hygiene_instructions_placeholder()}
						value={instructions}
						onValueChange={setInstructions}
						className="mt-2"
					/>
					<p className="mt-1 text-end font-mono text-xs text-muted-foreground tabular-nums">
						{m.hygiene_char_count({ count: instructions.length, max: 4_000 })}
					</p>
				</div>
			</SettingsGroup>
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={disconnected}
					leadingIcon={<RefreshCw aria-hidden="true" />}
					loading={check.isPending}
					size="sm"
					variant="secondary"
					onClick={() => check.mutate()}
				>
					{m.hygiene_check()}
				</Button>
				<Button
					disabled={disconnected}
					leadingIcon={<Sparkles aria-hidden="true" />}
					loading={deterministic.isPending}
					size="sm"
					variant="secondary"
					onClick={() => setConfirmClean(true)}
				>
					{m.hygiene_deterministic()}
				</Button>
				<Button
					disabled={disconnected}
					variant="secondary"
					leadingIcon={<Wrench aria-hidden="true" />}
					loading={spawn.isPending}
					size="sm"
					onClick={() => spawn.mutate(spawnInput)}
				>
					{m.hygiene_spawn()}
				</Button>
			</div>
			{lastSpawn === null ? null : (
				<p className="text-xs text-muted-foreground">
					{m.hygiene_last_spawn_notice()} ·{" "}
					{lastSpawn.dryRun ? m.hygiene_dry_run_badge() : m.hygiene_live_run_badge()} ·{" "}
					{scopeLabel(lastSpawn.scope)} ·{" "}
					<Link
						className="text-accent-ink underline-offset-4 hover:underline"
						params={{ sessionId: lastSpawn.sessionId }}
						to="/workspace/$sessionId"
					>
						{m.hygiene_open_session()}
					</Link>
				</p>
			)}
			<ConfirmDialog
				open={confirmClean}
				onOpenChange={setConfirmClean}
				title={m.settings_system_hygiene_confirm_title()}
				description={m.settings_system_hygiene_confirm_desc()}
				confirmLabel={m.settings_system_hygiene_confirm_btn()}
				onConfirm={async () => {
					await deterministic.mutateAsync(deterministicInput);
				}}
			/>
		</div>
	);
}
