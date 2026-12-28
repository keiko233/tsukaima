"use client";

import {
	Alert,
	Button,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	Field,
	Input,
	usePluginI18n,
	usePluginPanel,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Ban, Save } from "lucide-react";
import { useState } from "react";
import { PROACTIVE_SCHEDULER_PLUGIN_ID } from "./manifest.ts";

export interface ScheduledTaskRow {
	readonly attempts: number;
	readonly conversationId: string;
	readonly id: string;
	readonly kind: string;
	readonly lastError: string | null;
	readonly maxAttempts: number;
	readonly occurrences: number;
	readonly prompt: string;
	readonly scheduledForMs: number;
	readonly status: string;
}

const rpcName = (method: string): string => `${PROACTIVE_SCHEDULER_PLUGIN_ID}.${method}`;

export function ProactiveTaskRow({
	onChanged,
	task,
}: {
	readonly onChanged: () => Promise<void>;
	readonly task: ScheduledTaskRow;
}) {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const toast = usePluginToast();
	const [prompt, setPrompt] = useState(task.prompt);
	const [saving, setSaving] = useState(false);
	const [cancelOpen, setCancelOpen] = useState(false);

	const updatePrompt = async () => {
		setSaving(true);
		try {
			await panel.rpc.call(rpcName("tasks.updatePrompt"), { prompt, taskId: task.id });
			toast.success(t.t("policy_saved"));
			await onChanged();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setSaving(false);
		}
	};

	const cancel = async () => {
		await panel.rpc.call(rpcName("tasks.cancel"), { taskId: task.id });
		toast.success(t.t("task_cancelled"));
		await onChanged();
	};

	return (
		<Disclosure className="border-t border-border px-4 first:border-t-0">
			<DisclosureTrigger>
				<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-base">
					<span className="font-medium text-ink">{task.kind}</span>
					<span className="text-xs text-muted-foreground">{task.status}</span>
					<span className="break-all font-mono text-xs text-muted-foreground">
						{task.conversationId}
					</span>
					<span className="font-mono text-xs tabular-nums text-muted-foreground">
						{new Date(task.scheduledForMs).toISOString()}
					</span>
					<span className="font-mono text-xs tabular-nums text-muted-foreground">
						{task.attempts}/{task.maxAttempts}
					</span>
				</span>
			</DisclosureTrigger>
			<DisclosurePanel>
				<div className="space-y-3 pb-3">
					<Field label={t.t("task_prompt")}>
						<Input aria-label={t.t("task_prompt")} value={prompt} onValueChange={setPrompt} />
					</Field>
					{task.lastError === null ? null : <Alert tone="warning">{task.lastError}</Alert>}
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Button
							leadingIcon={<Ban />}
							size="sm"
							variant="danger"
							onClick={() => setCancelOpen(true)}
						>
							{t.t("task_cancel")}
						</Button>
						<Button
							loading={saving}
							leadingIcon={<Save />}
							size="sm"
							variant="secondary"
							onClick={() => void updatePrompt()}
						>
							{t.t("task_update_prompt")}
						</Button>
					</div>
				</div>
			</DisclosurePanel>
			<ConfirmDialog
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={t.t("task_cancel")}
				description={task.prompt || task.id}
				confirmLabel={t.t("task_cancel")}
				confirmIcon={<Ban />}
				onConfirm={cancel}
			/>
		</Disclosure>
	);
}
