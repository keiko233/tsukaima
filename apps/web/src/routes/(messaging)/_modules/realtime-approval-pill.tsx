"use client";

import type { RealtimePendingApproval } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { ShieldAlert } from "lucide-react";
import { m } from "@/paraglide/messages";
import type {
	RealtimeApprovalControlState,
	RealtimeApprovalDecision,
} from "./realtime-copilot-logic";

function approvalHint(control: RealtimeApprovalControlState, resolving: boolean): string {
	if (control.expired) return m.realtime_copilot_approval_expired();
	if (resolving) return m.realtime_copilot_approval_resolving();
	if (control.arming) return m.realtime_copilot_approval_arming();
	return m.realtime_copilot_approval_hint();
}

function approvalDetail(approval: RealtimePendingApproval): string | null {
	const { call } = approval;
	if (call.toolName === "realtime_device_act") {
		return call.arguments.intentSummary;
	}
	if (call.toolName === "realtime_goal_control") {
		return call.arguments.objective ?? call.arguments.message ?? null;
	}
	return null;
}

export interface RealtimeApprovalPillProps {
	readonly approval: RealtimePendingApproval;
	readonly control: RealtimeApprovalControlState;
	readonly resolving: boolean;
	readonly onResolve: (decision: RealtimeApprovalDecision) => void;
}

export function RealtimeApprovalPill(props: RealtimeApprovalPillProps) {
	const { approval, control, resolving } = props;
	const detail = approvalDetail(approval);
	return (
		<div
			role="group"
			aria-label={m.realtime_copilot_approval_title()}
			className={cn(
				"space-y-1.5 rounded-lg border p-2.5",
				control.expired ? "border-border bg-muted/30" : "border-amber-500/40 bg-amber-500/10",
			)}
		>
			<div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
				<ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
				{m.realtime_copilot_approval_title()}
			</div>
			<p className="text-[11px] leading-4 text-muted-foreground">
				{approvalHint(control, resolving)}
			</p>
			{detail !== null && detail.length > 0 ? (
				<p className="break-words text-[11px] leading-4 text-ink">{detail}</p>
			) : null}
			<div className="flex items-center justify-end gap-1.5">
				<Button
					type="button"
					size="xs"
					variant="outline"
					disabled={control.denyDisabled}
					onClick={() => props.onResolve("deny")}
				>
					{m.realtime_copilot_deny()}
				</Button>
				<Button
					type="button"
					size="xs"
					variant="primary"
					disabled={control.approveDisabled}
					onClick={() => props.onResolve("approve")}
				>
					{m.realtime_copilot_approve()}
				</Button>
			</div>
		</div>
	);
}
