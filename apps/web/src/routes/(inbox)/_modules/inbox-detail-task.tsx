"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InboxTaskItem } from "@tsukaima/contracts";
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
import { useEffect, useMemo, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell, InboxShortcutHints } from "./inbox-detail-shared";
import { clearTaskDraft, getTaskDraft, setTaskDraft } from "./inbox-draft-store";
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
import { focusFirstInvalidSchemaField, runStepToLedger } from "./inbox-task-ledger";
import {
	createInitialSchemaValues,
	parseTaskInputSchema,
	validateAndBuildTaskInput,
	type TaskSchemaValues,
} from "./task-schema";
import { TaskSchemaForm } from "./task-schema-form";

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
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const [cancelOpen, setCancelOpen] = useState(false);
	const formContainerRef = useRef<HTMLDivElement>(null);
	const mountedRef = useRef(true);
	const itemId = item.id;
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const parsedSchema = useMemo(
		() => parseTaskInputSchema(item.inputRequest.kind, item.inputRequest.schema),
		[item.inputRequest.kind, item.inputRequest.schema],
	);
	const [schemaValues, setSchemaValues] = useState<TaskSchemaValues>(
		() => getTaskDraft(item.id)?.values ?? createInitialSchemaValues(parsedSchema),
	);
	const [rawText, setRawText] = useState(() => getTaskDraft(item.id)?.rawText ?? "");
	const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
	const [rawError, setRawError] = useState<string | undefined>(undefined);

	useEffect(() => {
		const saved = getTaskDraft(item.id);
		setSchemaValues(saved?.values ?? createInitialSchemaValues(parsedSchema));
		setRawText(saved?.rawText ?? "");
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
				clearTaskDraft(itemId);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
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
				if (mountedRef.current) setCancelOpen(false);
				clearTaskDraft(itemId);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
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
			const firstInvalidName =
				parsedSchema.mode === "object"
					? parsedSchema.properties.find((prop) => prop.name in validated.errors)?.name
					: undefined;
			const isRawInvalid = validated.rawError !== undefined;
			queueMicrotask(() => {
				focusFirstInvalidSchemaField(
					formContainerRef.current,
					firstInvalidName,
					isRawInvalid,
				);
			});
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
				<p className="text-lg font-semibold wrap-anywhere text-ink">{lead}</p>
				{rest.map((paragraph, index) => (
					<p key={index} className="text-base wrap-anywhere text-ink-soft">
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
				<div ref={formContainerRef}>
					<TaskSchemaForm
						parsed={parsedSchema}
						values={schemaValues}
						rawText={rawText}
						errors={fieldErrors}
						{...(rawError === undefined ? {} : { rawError })}
						disabled={supplyInput.isPending}
						onValueChange={(name, value) => {
							setSchemaValues((current) => {
								const next = { ...current, [name]: value };
								setTaskDraft(item.id, { rawText, values: next });
								return next;
							});
							setFieldErrors((current) => {
								if (!(name in current)) return current;
								const next = { ...current };
								delete next[name];
								return next;
							});
						}}
						onRawTextChange={(next) => {
							setRawText(next);
							setTaskDraft(item.id, { rawText: next, values: schemaValues });
							setRawError(undefined);
						}}
					/>
				</div>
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
						<InboxShortcutHints showAllow={false} showDeny denyLabel={m.inbox_hint_dont_answer()} />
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
				confirmDisabled={disconnected}
				tone="danger"
				loading={cancelTask.isPending}
				onConfirm={async () => {
					await cancelTask.mutateAsync({ taskId: item.taskId });
				}}
			/>
		</InboxDetailShell>
	);
}
