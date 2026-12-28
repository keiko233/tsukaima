"use client";

import type { RunStep } from "@tsukaima/contracts";
import { CodeBlock, type LedgerStep } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatInboxDuration } from "./inbox-helpers";

export function runStepToLedger(step: RunStep, index: number): LedgerStep {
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

export function focusFirstInvalidSchemaField(
	root: HTMLElement | null,
	firstInvalidName: string | undefined,
	isRawInvalid: boolean,
): void {
	if (!root) return;
	const wrapper =
		firstInvalidName !== undefined
			? Array.from(root.querySelectorAll<HTMLElement>("[data-schema-field]")).find(
					(el) => el.dataset.schemaField === firstInvalidName,
				)
			: isRawInvalid
				? root.querySelector<HTMLElement>("[data-schema-raw]")
				: null;
	if (!wrapper) return;
	wrapper.scrollIntoView?.({ block: "nearest" });
	const focusable = wrapper.querySelector<HTMLElement>(
		"input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex='-1'])",
	);
	focusable?.focus();
}
