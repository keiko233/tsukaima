"use client";

import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { Play, ShieldAlert, Square, VideoOff } from "lucide-react";
import { m } from "@/paraglide/messages";
import type { RealtimeCopilotErrorKey, RealtimeCopilotStatus } from "./realtime-copilot-logic";
import { RealtimeApprovalPill } from "./realtime-approval-pill";
import { captionRowText } from "./rolling-captions";
import { useRealtimeCopilotSession } from "./use-realtime-copilot-session";

const STATUS_TONE: Record<RealtimeCopilotStatus, string> = {
	connecting: "border-border bg-muted/50 text-foreground",
	error: "border-destructive/40 bg-destructive/10 text-destructive",
	idle: "border-border bg-muted/50 text-muted-foreground",
	live: "border-primary/40 bg-primary/10 text-primary",
	reconnecting: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
	starting: "border-border bg-muted/50 text-foreground",
	stopped: "border-border bg-muted/50 text-muted-foreground",
	stopping: "border-border bg-muted/50 text-muted-foreground",
};

const ACTIVE_STATUSES: ReadonlySet<RealtimeCopilotStatus> = new Set([
	"starting",
	"connecting",
	"live",
	"reconnecting",
	"stopping",
]);

function statusLabel(status: RealtimeCopilotStatus): string {
	switch (status) {
		case "starting":
			return m.realtime_copilot_status_starting();
		case "connecting":
			return m.realtime_copilot_status_connecting();
		case "live":
			return m.realtime_copilot_status_live();
		case "reconnecting":
			return m.realtime_copilot_status_reconnecting();
		case "stopping":
			return m.realtime_copilot_status_stopping();
		case "stopped":
			return m.realtime_copilot_status_stopped();
		case "error":
			return m.realtime_copilot_status_error();
		default:
			return m.realtime_copilot_status_idle();
	}
}

function errorLabel(errorKey: RealtimeCopilotErrorKey): string {
	switch (errorKey) {
		case "mic":
			return m.realtime_copilot_error_mic();
		case "connection":
			return m.realtime_copilot_error_connection();
		case "session":
			return m.realtime_copilot_error_session();
		case "approval":
			return m.realtime_copilot_error_approval();
		default:
			return m.realtime_copilot_error_generic();
	}
}

export interface RealtimeCopilotPanelProps {
	readonly conversationId: string;
	readonly targetId?: string | undefined;
}

export function RealtimeCopilotPanel(props: RealtimeCopilotPanelProps) {
	const session = useRealtimeCopilotSession({
		conversationId: props.conversationId,
		...(props.targetId === undefined ? {} : { targetId: props.targetId }),
	});
	const active = ACTIVE_STATUSES.has(session.status);
	const showVideo = active && !session.privacyBlocked;

	return (
		<section className="space-y-2.5" aria-label={m.realtime_copilot_title()}>
			<div className="flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<ShieldAlert className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
					<h3 className="truncate text-xs font-semibold text-ink">{m.realtime_copilot_title()}</h3>
				</div>
				<span
					className={cn(
						"shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium",
						STATUS_TONE[session.status],
					)}
				>
					{statusLabel(session.status)}
				</span>
			</div>

			<div className="flex items-center justify-between gap-2">
				<Button
					type="button"
					size="sm"
					variant={active ? "secondary" : "primary"}
					onClick={() => (active ? session.stop() : void session.start())}
				>
					{active ? <Square className="size-3.5" /> : <Play className="size-3.5" />}
					{active ? m.realtime_copilot_stop() : m.realtime_copilot_start()}
				</Button>
				{session.privacyBlocked ? (
					<span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
						<VideoOff className="size-3" aria-hidden="true" />
						{m.realtime_copilot_privacy_blocked()}
					</span>
				) : null}
			</div>

			{session.errorKey !== null ? (
				<p role="alert" className="text-[11px] leading-4 text-destructive">
					{errorLabel(session.errorKey)}
				</p>
			) : null}

			<canvas
				ref={session.canvasRef}
				aria-hidden="true"
				className={cn(
					"aspect-video w-full rounded-lg border border-border bg-black",
					!showVideo && "hidden",
				)}
			/>

			{session.pendingApproval !== null ? (
				<RealtimeApprovalPill
					approval={session.pendingApproval}
					control={session.approvalControl}
					resolving={session.approvalResolving}
					onResolve={(decision) => void session.resolveApproval(decision)}
				/>
			) : null}

			<div className="space-y-1 rounded-lg border border-border/80 bg-muted/25 p-2.5">
				<div className="text-[11px] font-semibold text-muted-foreground">
					{m.realtime_copilot_captions()}
				</div>
				{session.captions.rows.length === 0 ? (
					<p className="text-[11px] text-muted-foreground">{m.realtime_copilot_captions_empty()}</p>
				) : (
					<ol className="space-y-1">
						{session.captions.rows.map((row, index) => (
							<li key={`${row.updatedAtMs}-${index}`} className="text-[11px] leading-4">
								<span
									className={cn(
										"font-semibold",
										row.source === "user" ? "text-foreground" : "text-primary",
									)}
								>
									{row.source === "user" ? m.voice_call_you() : m.voice_call_assistant()}
								</span>
								<span className="text-ink">: {captionRowText(row)}</span>
							</li>
						))}
					</ol>
				)}
			</div>
		</section>
	);
}
