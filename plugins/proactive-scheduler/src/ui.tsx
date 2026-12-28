"use client";

import {
	Alert,
	Button,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EmptyState,
	Field,
	Input,
	PluginPage,
	PluginSection,
	PreferenceRow,
	SaveBar,
	StatGrid,
	Switch,
	definePluginUi,
	usePluginI18n,
	usePluginPanel,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Play, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { i18n } from "./i18n.ts";
import { PROACTIVE_SCHEDULER_PLUGIN_ID } from "./manifest.ts";
import {
	DEFAULT_POLICY_DRAFT,
	countDraftDiffs,
	draftFromPolicy,
	toMs,
	toRatio,
	type DecisionRow,
	type OverviewResponse,
	type PolicyDraft,
	type SimulationRow,
} from "./ui-helpers.ts";
import { ProactiveTaskRow, type ScheduledTaskRow } from "./ui-task-row.tsx";

const rpcName = (method: string): string => `${PROACTIVE_SCHEDULER_PLUGIN_ID}.${method}`;

function SchedulerPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const toast = usePluginToast();
	const [overview, setOverview] = useState<OverviewResponse | null>(null);
	const [tasks, setTasks] = useState<readonly ScheduledTaskRow[]>([]);
	const [decisions, setDecisions] = useState<readonly DecisionRow[]>([]);
	const [simulations, setSimulations] = useState<readonly SimulationRow[]>([]);
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [resetOpen, setResetOpen] = useState(false);
	const [simulateConversation, setSimulateConversation] = useState("");
	const [createConversation, setCreateConversation] = useState("");
	const [createPrompt, setCreatePrompt] = useState("");
	const [createKind, setCreateKind] = useState("remind");
	const [createDelay, setCreateDelay] = useState("10");
	const [draft, setDraft] = useState<PolicyDraft>(DEFAULT_POLICY_DRAFT);
	const [baseline, setBaseline] = useState<PolicyDraft>(DEFAULT_POLICY_DRAFT);
	const [enabled, setEnabled] = useState(false);
	const [bubbleGate, setBubbleGate] = useState(false);

	const setField = <K extends keyof PolicyDraft>(key: K, value: PolicyDraft[K]) =>
		setDraft((current) => ({ ...current, [key]: value }));

	const refresh = async (): Promise<void> => {
		setLoading(true);
		try {
			const [nextOverview, taskResult, decisionResult] = await Promise.all([
				panel.rpc.call<OverviewResponse>(rpcName("overview")),
				panel.rpc.call<{ tasks: readonly ScheduledTaskRow[] }>(rpcName("tasks.list"), {
					limit: 50,
				}),
				panel.rpc.call<{ decisions: readonly DecisionRow[] }>(rpcName("decisions.list"), {
					limit: 30,
				}),
			]);
			setOverview(nextOverview);
			setTasks(taskResult.tasks ?? []);
			setDecisions(decisionResult.decisions ?? []);
			setEnabled(nextOverview.globalPolicy.enabled);
			setBubbleGate(nextOverview.globalPolicy.bubbleGate);
			const nextDraft = draftFromPolicy(nextOverview.globalPolicy);
			setDraft(nextDraft);
			setBaseline(nextDraft);
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void refresh();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const patchPolicy = async (patch: Record<string, unknown>): Promise<boolean> => {
		setSaving(true);
		try {
			await panel.rpc.call(rpcName("policies.save"), { patch, scope: "global" });
			toast.success(t.t("policy_saved"));
			await refresh();
			return true;
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
			return false;
		} finally {
			setSaving(false);
		}
	};

	const savePolicy = async (): Promise<boolean> => {
		const ranges = draft.quietRanges
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0)
			.flatMap((entry) => {
				const [start, end] = entry.split("-").map((value) => value.trim());
				return start === undefined || end === undefined ? [] : [{ end, start }];
			});
		return patchPolicy({
			backoffMs: toMs(draft.backoff),
			bubbleGate,
			cooldownMs: toMs(draft.cooldown),
			dailyCap: Math.max(0, Number(draft.dailyCap) || 0),
			enabled,
			hourlyCap: Math.max(0, Number(draft.hourlyCap) || 0),
			maxIdleMs: toMs(draft.maxIdle),
			minIdleMs: toMs(draft.minIdle),
			minMessages: Math.max(0, Number(draft.minMessages) || 0),
			minWarmness: toRatio(draft.minWarmness),
			probability: toRatio(draft.probability),
			quietHours: { enabled: ranges.length > 0, ranges, timezoneOffsetMinutes: 0 },
		});
	};

	const resetPolicies = async () => {
		await panel.rpc.call(rpcName("policies.reset"), { confirm: true });
		toast.success(t.t("policy_reset_done"));
		await refresh();
	};

	const runSimulation = async () => {
		try {
			const result = await panel.rpc.call<{ rows: readonly SimulationRow[] }>(
				rpcName("simulate"),
				simulateConversation.trim().length === 0
					? {}
					: { conversationId: simulateConversation.trim() },
			);
			setSimulations(result.rows ?? []);
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		}
	};

	const runTick = async () => {
		try {
			await panel.rpc.call(rpcName("tick"));
			toast.success(t.t("tick_done"));
			await refresh();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		}
	};

	const createTask = async () => {
		try {
			await panel.rpc.call(rpcName("tasks.create"), {
				conversationId: createConversation.trim(),
				delayMs: toMs(createDelay),
				kind: createKind,
				prompt: createPrompt,
			});
			toast.success(t.t("task_created"));
			setCreatePrompt("");
			await refresh();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		}
	};

	const stats = overview?.stats;
	const dirtyCount = countDraftDiffs(draft, baseline);

	return (
		<PluginPage
			actions={
				<Button loading={loading} leadingIcon={<RefreshCw />} size="sm" variant="secondary" onClick={() => void refresh()}>
					{t.t("refresh")}
				</Button>
			}
			description={t.t("description")}
			title={t.t("title")}
		>
			<PluginSection title={t.t("overview")}>
				<div className="space-y-3 p-4">
					<StatGrid
						items={[
							{
								label: t.t("stats_enabled"),
								value: overview?.enabled ? t.t("enabled") : t.t("disabled"),
							},
							{ label: t.t("stats_tasks"), value: stats?.tasks ?? 0 },
							{ label: t.t("stats_pending"), value: stats?.pending ?? 0 },
							{ label: t.t("stats_decisions"), value: stats?.decisions ?? 0 },
							{ label: t.t("stats_delivered"), value: stats?.delivered ?? 0 },
							{ label: t.t("stats_skipped"), value: stats?.skipped ?? 0 },
						]}
					/>
					<div className="flex justify-end border-t border-border pt-3">
						<Button variant="primary" leadingIcon={<Play />} size="sm" onClick={() => void runTick()}>
							{t.t("tick")}
						</Button>
					</div>
				</div>
			</PluginSection>

			<PluginSection
				description={t.t("policy_description")}
				title={t.t("policy")}
				actions={
					<Button
						leadingIcon={<Trash2 />}
						size="sm"
						variant="danger"
						onClick={() => setResetOpen(true)}
					>
						{t.t("policy_reset")}
					</Button>
				}
			>
				<div>
					<PreferenceRow label={t.t("policy_enabled")}>
						<Switch
							aria-label={t.t("policy_enabled")}
							checked={enabled}
							disabled={saving}
							onCheckedChange={(next) => {
								setEnabled(next);
								void patchPolicy({ enabled: next });
							}}
						/>
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_bubble_gate")}>
						<Switch
							aria-label={t.t("policy_bubble_gate")}
							checked={bubbleGate}
							disabled={saving}
							onCheckedChange={(next) => {
								setBubbleGate(next);
								void patchPolicy({ bubbleGate: next });
							}}
						/>
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_daily_cap")}>
						<Input aria-label={t.t("policy_daily_cap")} className="w-28" type="number" value={draft.dailyCap} onValueChange={(v) => setField("dailyCap", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_hourly_cap")}>
						<Input aria-label={t.t("policy_hourly_cap")} className="w-28" type="number" value={draft.hourlyCap} onValueChange={(v) => setField("hourlyCap", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_cooldown")}>
						<Input aria-label={t.t("policy_cooldown")} className="w-28" type="number" value={draft.cooldown} onValueChange={(v) => setField("cooldown", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_backoff")}>
						<Input aria-label={t.t("policy_backoff")} className="w-28" type="number" value={draft.backoff} onValueChange={(v) => setField("backoff", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_min_messages")}>
						<Input aria-label={t.t("policy_min_messages")} className="w-28" type="number" value={draft.minMessages} onValueChange={(v) => setField("minMessages", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_min_idle")}>
						<Input aria-label={t.t("policy_min_idle")} className="w-28" type="number" value={draft.minIdle} onValueChange={(v) => setField("minIdle", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_max_idle")}>
						<Input aria-label={t.t("policy_max_idle")} className="w-28" type="number" value={draft.maxIdle} onValueChange={(v) => setField("maxIdle", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_min_warmness")}>
						<Input aria-label={t.t("policy_min_warmness")} className="w-28" type="number" value={draft.minWarmness} onValueChange={(v) => setField("minWarmness", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_probability")}>
						<Input aria-label={t.t("policy_probability")} className="w-28" type="number" value={draft.probability} onValueChange={(v) => setField("probability", v)} />
					</PreferenceRow>
					<PreferenceRow label={t.t("policy_quiet")} hint={t.t("policy_quiet_ranges")}>
						<Input aria-label={t.t("policy_quiet")} value={draft.quietRanges} onValueChange={(v) => setField("quietRanges", v)} />
					</PreferenceRow>
				</div>
				<SaveBar
					dirtyCount={dirtyCount}
					name={t.t("policy")}
					saving={saving}
					saveLabel={t.t("policy_save")}
					onDiscard={() => setDraft(baseline)}
					onSave={savePolicy}
				/>
			</PluginSection>

			<PluginSection title={t.t("tasks")}>
				<div className="space-y-3 p-4">
					<div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_8rem_auto] sm:items-end">
						<Field label={t.t("task_conversation")}>
							<Input placeholder={t.t("conversation_placeholder")} aria-label={t.t("task_conversation")} value={createConversation} onValueChange={setCreateConversation} />
						</Field>
						<Field label={t.t("task_kind")}>
							<Input aria-label={t.t("task_kind")} value={createKind} onValueChange={setCreateKind} />
						</Field>
						<Field label={t.t("task_delay")}>
							<Input aria-label={t.t("task_delay")} type="number" value={createDelay} onValueChange={setCreateDelay} />
						</Field>
						<Button variant="primary" disabled={createConversation.trim().length === 0 || createPrompt.trim().length === 0} size="sm" onClick={() => void createTask()}>
							{t.t("task_create")}
						</Button>
					</div>
					<Field label={t.t("task_prompt")}>
						<Input aria-label={t.t("task_prompt")} value={createPrompt} onValueChange={setCreatePrompt} />
					</Field>
				</div>
				{tasks.length === 0 ? (
					<EmptyState title={t.t("tasks_empty")} />
				) : (
					<div>
						{tasks.map((task) => (
							<ProactiveTaskRow key={task.id} onChanged={refresh} task={task} />
						))}
					</div>
				)}
			</PluginSection>

			<PluginSection description={t.t("simulate_description")} title={t.t("simulate")}>
				<div className="space-y-3 p-4">
					<div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
						<Field label={t.t("task_conversation")}>
							<Input placeholder={t.t("conversation_placeholder")} aria-label={t.t("task_conversation")} value={simulateConversation} onValueChange={setSimulateConversation} />
						</Field>
						<Button leadingIcon={<Play />} size="sm" variant="secondary" onClick={() => void runSimulation()}>
							{t.t("simulate_run")}
						</Button>
					</div>
					<Alert tone="info">{t.t("simulate_only")}</Alert>
				</div>
				{simulations.length === 0 ? null : (
					<div>
						{simulations.map((row) => (
							<Disclosure
								key={row.conversationId}
								defaultOpen
								className="border-t border-border px-4"
							>
								<DisclosureTrigger>
									<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-base">
										<span className="break-all font-mono text-xs">{row.conversationId}</span>
										<span className="text-xs text-muted-foreground">
											{row.eligible ? t.t("gate_passed") : t.t("gate_blocked")}
										</span>
									</span>
								</DisclosureTrigger>
								<DisclosurePanel>
									<ul className="pb-3 text-xs">
										{row.gates.map((gate) => (
											<li
												key={`${row.conversationId}:${gate.gate}`}
												className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border py-1.5 last:border-b-0"
											>
												<span className="font-mono text-xs">{gate.gate}</span>
												<span className="font-mono text-xs tabular-nums text-muted-foreground">
													{gate.status}
												</span>
												{gate.reason === undefined ? null : (
													<span className="min-w-0 wrap-anywhere text-muted-foreground">
														{gate.reason}
													</span>
												)}
											</li>
										))}
									</ul>
								</DisclosurePanel>
							</Disclosure>
						))}
					</div>
				)}
			</PluginSection>

			<PluginSection title={t.t("decisions")}>
				{decisions.length === 0 ? (
					<EmptyState title={t.t("decisions_empty")} />
				) : (
					<div className="px-4 text-xs">
						<div className="hidden gap-x-4 border-b border-border py-2 text-sm font-medium text-muted-foreground sm:grid sm:grid-cols-[6rem_7rem_8rem_minmax(0,1fr)_11rem]">
							<span>{t.t("task_kind")}</span>
							<span>{t.t("decision_gate")}</span>
							<span>{t.t("decision_outcome")}</span>
							<span>{t.t("decision_marker")}</span>
							<span aria-hidden="true" />
						</div>
						{decisions.map((decision) => (
							<div
								key={decision.id}
								className="grid gap-x-4 gap-y-1 border-b border-border py-2 font-mono tabular-nums last:border-b-0 sm:grid-cols-[6rem_7rem_8rem_minmax(0,1fr)_11rem]"
							>
								<span>{decision.kind}</span>
								<span>{decision.gateResult}</span>
								<span>{decision.deliveryStatus ?? t.t("none")}</span>
								<span className="break-all">{decision.marker ?? t.t("none")}</span>
								<span className="text-muted-foreground sm:text-end">
									{new Date(decision.createdAtMs).toISOString()}
								</span>
							</div>
						))}
					</div>
				)}
			</PluginSection>

			<PluginSection title={panel.plugin.name}>
				<div className="p-4 font-mono text-xs text-muted-foreground">
					{t.t("plugin_identity", { id: panel.plugin.id, version: panel.plugin.version })}
				</div>
			</PluginSection>

			<ConfirmDialog
				open={resetOpen}
				onOpenChange={setResetOpen}
				title={t.t("policy_reset")}
				description={t.t("policy_description")}
				confirmLabel={t.t("policy_reset")}
				confirmIcon={<Trash2 />}
				onConfirm={resetPolicies}
			/>
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "bell-ring",
	panels: [
		{
			component: SchedulerPanel,
			icon: "bell-ring",
			id: "scheduler",
			title: (t) => t("panel_scheduler"),
		},
	],
});
