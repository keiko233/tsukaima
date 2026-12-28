"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InboxTaskItem, RunStep } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	CodeBlock,
	ConfirmDialog,
	PreferenceRow,
	RunLedger,
	SettingsGroup,
	StatusBadge,
	type LedgerStep,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell, InboxShortcutHints } from "./inbox-detail-shared";
import {
	formatArgsBlock,
	formatInboxDuration,
	inboxContextLabel,
	inboxItemTitle,
	splitLeadParagraphs,
	taskSideEffectBadge,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";
import {
	createInitialSchemaValues,
	parseTaskInputSchema,
	validateAndBuildTaskInput,
	type TaskSchemaValues,
} from "./task-schema";
import { TaskSchemaForm } from "./task-schema-form";

function runStepToLedger(step: RunStep, index: number): LedgerStep {
	switch (step.kind) {
		case "model": {
			const durationMs =
				step.endedAtMs !== undefined ? Math.max(0, step.endedAtMs - step.startedAtMs) : undefined;
			return {
				id: `step-model-${index}`,
				state:
					step.status === "failed"
						? "bad"
						: step.status === "running"
							? "run"
							: step.status === "retry"
								? "wait"
								: "ok",
				title: m.inbox_ledger_model_step({ call: step.call }),
				...(durationMs !== undefined ? { meta: formatInboxDuration(durationMs) } : {}),
				...(step.error !== undefined ? { detail: step.error } : {}),
			};
		}
		case "thinking":
			return {
				id: `step-thinking-${index}`,
				state: "ok",
				title: m.inbox_ledger_thinking_step(),
				detail: step.text,
			};
		case "tool":
			return {
				id: `step-tool-${index}`,
				state: step.isError ? "bad" : "ok",
				title: step.toolName,
				...(step.output.trim().length > 0
					? {
							output: <CodeBlock code={step.output} label={step.toolName} />,
							outputKind: step.isError ? "failure" : "raw",
						}
					: {}),
			};
		case "text":
			return {
				id: `step-text-${index}`,
				state: "ok",
				title: m.inbox_ledger_text_step(),
				detail: step.text,
			};
		case "failure":
			return {
				id: `step-failure-${index}`,
				state: "bad",
				title: m.inbox_ledger_failure_step(),
				detail: step.detail,
			};
	}
}

export interface InboxDetailActionHandlers {
	readonly registerHandlers?: (handlers: {
		readonly onAllow?: () => void;
		readonly onDeny?: () => void;
	}) => void;
}

export function InboxDetailTask({
	focusHeadingToken,
	item,
	kindFilter,
	nowMs,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxTaskItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onAnswered: () => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const [cancelOpen, setCancelOpen] = useState(false);

	const parsedSchema = useMemo(
		() => parseTaskInputSchema(item.inputRequest.kind, item.inputRequest.schema),
		[item.inputRequest.kind, item.inputRequest.schema],
	);
	const [schemaValues, setSchemaValues] = useState<TaskSchemaValues>(() =>
		createInitialSchemaValues(parsedSchema),
	);
	const [rawText, setRawText] = useState("");
	const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
	const [rawError, setRawError] = useState<string | undefined>(undefined);

	useEffect(() => {
		setSchemaValues(createInitialSchemaValues(parsedSchema));
		setRawText("");
		setFieldErrors({});
		setRawError(undefined);
	}, [item.id, parsedSchema]);

	const runStepsQuery = useQuery({
		...orpc.admin.sessions.runSteps.queryOptions({
			input: {
				runId: item.originRunId ?? "",
				sessionId: item.ownerSessionId,
			},
		}),
		enabled: item.originRunId !== null,
	});

	const supplyInput = useMutation(
		orpc.admin.tasks.supplyInput.mutationOptions({
			onError: (error, vars) => {
				const action =
					item.kind === "approval"
						? vars.approved
							? m.inbox_action_allow_continue()
							: m.inbox_action_deny()
						: vars.approved
							? m.inbox_action_send_answer()
							: m.inbox_action_dont_answer();
				toast.error(m.inbox_toast_action_failed({ action }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (_data, vars) => {
				if (item.kind === "approval") {
					toast.success(vars.approved ? m.inbox_toast_allowed() : m.inbox_toast_denied());
				} else {
					toast.success(vars.approved ? m.inbox_toast_answer_sent() : m.inbox_toast_denied());
				}
				await invalidateInbox();
				onAnswered();
			},
		}),
	);

	const cancelTask = useMutation(
		orpc.admin.tasks.cancel.mutationOptions({
			onError: (error) => {
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_cancel_task() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async () => {
				toast.success(m.inbox_toast_task_cancelled());
				setCancelOpen(false);
				await invalidateInbox();
				onAnswered();
			},
		}),
	);

	const isApproval = item.kind === "approval";
	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));
	const title = inboxItemTitle(item);
	const contextText = inboxContextLabel(item.context);
	const { lead, rest } = splitLeadParagraphs(item.inputRequest.prompt);
	const argsBlock = formatArgsBlock(item.argsSummary);
	const effect = taskSideEffectBadge(item.sideEffect);

	const handleApprove = () => {
		if (disconnected || supplyInput.isPending || !item.resumable) return;
		supplyInput.mutate({ approved: true, taskId: item.taskId });
	};

	const handleDeny = () => {
		if (disconnected || supplyInput.isPending || !item.resumable) return;
		supplyInput.mutate({ approved: false, taskId: item.taskId });
	};

	const handleSendAnswer = () => {
		if (disconnected || supplyInput.isPending || !item.resumable) return;
		const validated = validateAndBuildTaskInput(
			parsedSchema,
			schemaValues,
			rawText,
			item.inputRequest.kind,
		);
		if (!validated.ok) {
			setFieldErrors(validated.errors);
			setRawError(validated.rawError);
			return;
		}
		setFieldErrors({});
		setRawError(undefined);
		supplyInput.mutate({
			approved: true,
			input: validated.input,
			taskId: item.taskId,
		});
	};

	useEffect(() => {
		if (!registerHandlers) return;
		if (!item.resumable) {
			registerHandlers({});
			return;
		}
		registerHandlers({
			...(isApproval ? { onAllow: handleApprove } : {}),
			onDeny: handleDeny,
		});
	});

	const headerActions: PageHeaderAction[] =
		item.context.sessionId !== null
			? [
					{
						id: "open-context",
						label:
							item.context.surface === "workspace"
								? m.inbox_open_workspace()
								: m.inbox_open_chat(),
						icon: <ArrowUpRight aria-hidden="true" />,
						render:
							item.context.surface === "workspace" ? (
								<Link
									to="/workspace/$sessionId"
									params={{ sessionId: item.context.sessionId }}
								/>
							) : (
								<Link
									to="/chat/$sessionId"
									params={{ sessionId: item.context.sessionId }}
								/>
							),
					},
				]
			: [];

	const ledgerSteps: LedgerStep[] = useMemo(() => {
		const prior = (runStepsQuery.data?.steps ?? []).map((step, index) =>
			runStepToLedger(step, index),
		);
		return [
			...prior,
			{
				id: `wait-${item.id}`,
				state: "wait",
				title,
				meta: m.inbox_waiting({ duration: waitDuration }),
			},
		];
	}, [item.id, runStepsQuery.data?.steps, title, waitDuration]);

	return (
		<InboxDetailShell
			title={title}
			meta={[
				...(contextText ? [contextText] : []),
				m.inbox_waiting_run({ duration: waitDuration }),
			]}
			actions={headerActions}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			{!item.resumable ? (
				<Banner tone="warning" title={m.inbox_not_resumable()} />
			) : null}

			<div className="flex flex-col gap-2">
				<p className="text-lg font-semibold break-words text-ink">{lead}</p>
				{rest.map((paragraph, index) => (
					<p key={index} className="text-base break-words text-ink-soft">
						{paragraph}
					</p>
				))}
			</div>

			{argsBlock !== null ? (
				<section className="flex flex-col gap-2">
					<h2 className="text-sm font-semibold text-ink">{m.inbox_block_what_will_run()}</h2>
					<CodeBlock code={argsBlock.code} label={item.toolName} />
				</section>
			) : null}

			<SettingsGroup title={m.inbox_block_effect()}>
				<PreferenceRow label={m.inbox_effect_change_type()}>
					<StatusBadge state={effect.state} label={effect.label} />
				</PreferenceRow>
			</SettingsGroup>

			{!isApproval && item.resumable ? (
				<TaskSchemaForm
					parsed={parsedSchema}
					values={schemaValues}
					rawText={rawText}
					errors={fieldErrors}
					{...(rawError === undefined ? {} : { rawError })}
					disabled={disconnected || supplyInput.isPending}
					onValueChange={(name, value) => {
						setSchemaValues((current) => ({ ...current, [name]: value }));
						setFieldErrors((current) => {
							if (!(name in current)) return current;
							const next = { ...current };
							delete next[name];
							return next;
						});
					}}
					onRawTextChange={(next) => {
						setRawText(next);
						setRawError(undefined);
					}}
				/>
			) : null}

			<div className="flex flex-wrap items-center gap-2">
				{!item.resumable ? (
					<Button
						variant="danger"
						size="lg"
						className="max-md:h-11 max-md:w-full"
						disabled={disconnected || cancelTask.isPending}
						onClick={() => setCancelOpen(true)}
					>
						{m.inbox_action_cancel_task()}
					</Button>
				) : isApproval ? (
					<>
						<Button
							variant="primary"
							size="lg"
							className="max-md:h-11 max-md:w-full"
							loading={supplyInput.isPending && supplyInput.variables?.approved === true}
							disabled={disconnected || supplyInput.isPending}
							onClick={handleApprove}
						>
							{m.inbox_action_allow_continue()}
						</Button>
						<Button
							variant="danger"
							size="lg"
							className="max-md:h-11 max-md:w-full"
							loading={supplyInput.isPending && supplyInput.variables?.approved === false}
							disabled={disconnected || supplyInput.isPending}
							onClick={handleDeny}
						>
							{m.inbox_action_deny()}
						</Button>
						<InboxShortcutHints showAllow showDeny />
					</>
				) : (
					<>
						<Button
							variant="primary"
							size="lg"
							className="max-md:h-11 max-md:w-full"
							loading={supplyInput.isPending && supplyInput.variables?.approved === true}
							disabled={disconnected || supplyInput.isPending}
							onClick={handleSendAnswer}
						>
							{m.inbox_action_send_answer()}
						</Button>
						<Button
							variant="secondary"
							size="lg"
							className="max-md:h-11 max-md:w-full"
							loading={supplyInput.isPending && supplyInput.variables?.approved === false}
							disabled={disconnected || supplyInput.isPending}
							onClick={handleDeny}
						>
							{m.inbox_action_dont_answer()}
						</Button>
						<InboxShortcutHints showAllow={false} showDeny />
					</>
				)}
			</div>

			{item.originRunId !== null ? (
				<section className="flex flex-col gap-3 border-t border-border pt-5">
					<h2 className="text-sm font-semibold text-ink">{m.inbox_block_before_step()}</h2>
					<RunLedger steps={ledgerSteps} label={m.inbox_block_before_step()} />
				</section>
			) : null}

			<ConfirmDialog
				open={cancelOpen}
				onOpenChange={setCancelOpen}
				title={m.inbox_confirm_cancel_task_title()}
				description={m.inbox_confirm_cancel_task_body()}
				confirmLabel={m.inbox_action_cancel_task()}
				tone="danger"
				loading={cancelTask.isPending}
				onConfirm={async () => {
					await cancelTask.mutateAsync({ taskId: item.taskId });
				}}
			/>
		</InboxDetailShell>
	);
}
