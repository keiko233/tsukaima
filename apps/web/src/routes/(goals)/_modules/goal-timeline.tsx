import {
	goalStepEventPayloadSchema,
	type GoalEvent,
	type GoalStepEventPayload,
	type ModelRoleRouting,
	type ModelRoutingSource,
	type ModelRoutingView,
} from "@tsukaima/contracts";
import {
	Bot,
	BrainCircuit,
	Check,
	Eye,
	MousePointerClick,
	OctagonAlert,
	RefreshCw,
	ShieldCheck,
	Wrench,
	X,
	Zap,
} from "lucide-react";
import { m } from "@/paraglide/messages";

function sourceLabel(source: GoalStepEventPayload["source"]): string {
	if (source === "fast_path") return m.goals_trace_source_fast_path();
	if (source === "recovery") return m.goals_trace_source_recovery();
	return m.goals_trace_source_planner();
}

function kindLabel(kind: GoalStepEventPayload["kind"]): string {
	switch (kind) {
		case "observe":
			return m.goals_trace_kind_observe();
		case "action":
			return m.goals_trace_kind_action();
		case "decision":
			return m.goals_trace_kind_decision();
		case "verify":
			return m.goals_trace_kind_verify();
		case "escalate":
			return m.goals_trace_kind_escalate();
		case "tool":
			return m.goals_trace_kind_tool();
		case "recovery":
			return m.goals_trace_kind_recovery();
	}
}

function kindIcon(kind: GoalStepEventPayload["kind"]) {
	switch (kind) {
		case "observe":
			return <Eye aria-hidden="true" className="size-3" />;
		case "action":
			return <MousePointerClick aria-hidden="true" className="size-3" />;
		case "decision":
			return <BrainCircuit aria-hidden="true" className="size-3" />;
		case "verify":
			return <ShieldCheck aria-hidden="true" className="size-3" />;
		case "escalate":
			return <OctagonAlert aria-hidden="true" className="size-3" />;
		case "tool":
			return <Wrench aria-hidden="true" className="size-3" />;
		case "recovery":
			return <RefreshCw aria-hidden="true" className="size-3" />;
	}
}

function formatDuration(durationMs: number): string {
	if (durationMs < 1_000) return `${durationMs}ms`;
	return `${(durationMs / 1_000).toFixed(1)}s`;
}

function SourceBadge({ source }: { readonly source: GoalStepEventPayload["source"] }) {
	const fast = source === "fast_path";
	const recovery = source === "recovery";
	return (
		<span
			className={
				fast
					? "inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300"
					: recovery
						? "inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-300"
						: "inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300"
			}
		>
			{fast ? (
				<Zap aria-hidden="true" className="size-3" />
			) : recovery ? (
				<RefreshCw aria-hidden="true" className="size-3" />
			) : (
				<Bot aria-hidden="true" className="size-3" />
			)}
			{sourceLabel(source)}
		</span>
	);
}

function StepRow({
	event,
	payload,
}: {
	readonly event: GoalEvent;
	readonly payload: GoalStepEventPayload;
}) {
	return (
		<div className="space-y-1 border-b border-border/50 py-2 text-xs last:border-b-0">
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="font-mono text-[10px] text-muted-foreground">#{event.seq}</span>
				<SourceBadge source={payload.source} />
				<span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
					{kindIcon(payload.kind)}
					{kindLabel(payload.kind)}
				</span>
				{payload.toolName === undefined ? null : (
					<code className="font-mono text-[11px]">{payload.toolName}</code>
				)}
				{payload.ok === undefined ? null : (
					<span
						className={
							payload.ok
								? "inline-flex items-center gap-1 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
								: "inline-flex items-center gap-1 font-mono text-[10px] text-destructive"
						}
					>
						{payload.ok ? (
							<Check aria-hidden="true" className="size-3" />
						) : (
							<X aria-hidden="true" className="size-3" />
						)}
						{payload.ok ? m.goals_trace_ok() : m.goals_trace_failed()}
					</span>
				)}
				<span className="font-mono text-[10px] text-muted-foreground">
					{formatDuration(payload.durationMs)}
				</span>
				{payload.providerId === undefined || payload.modelId === undefined ? null : (
					<span className="font-mono text-[10px] text-muted-foreground">
						{payload.providerId}/{payload.modelId}
					</span>
				)}
				{payload.inputTokens === undefined && payload.outputTokens === undefined ? null : (
					<span className="font-mono text-[10px] text-muted-foreground">
						{m.goals_trace_tokens({
							input: String(payload.inputTokens ?? 0),
							output: String(payload.outputTokens ?? 0),
						})}
					</span>
				)}
				{payload.exitReason === undefined ? null : (
					<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
						{m.goals_trace_exit()}: {payload.exitReason}
					</span>
				)}
			</div>
			<p className="break-words text-[11px] text-muted-foreground">{payload.summary}</p>
		</div>
	);
}

function LifecycleRow({ event }: { readonly event: GoalEvent }) {
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/50 py-1.5 text-xs last:border-b-0">
			<div className="flex items-center gap-2">
				<span className="font-mono text-[10px] text-muted-foreground">#{event.seq}</span>
				<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
					{event.eventType}
				</span>
				<span className="text-[11px] text-muted-foreground">{event.actorKind}</span>
			</div>
			<code className="max-w-full truncate font-mono text-[11px] text-muted-foreground">
				{JSON.stringify(event.payload)}
			</code>
		</div>
	);
}

export function GoalTimeline({ events }: { readonly events: readonly GoalEvent[] }) {
	return (
		<div className="space-y-2 rounded-lg border border-border bg-card p-4">
			<div className="text-xs font-medium">{m.goals_events_heading()}</div>
			{events.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.goals_events_empty()}</p>
			) : (
				<div>
					{events.map((event) => {
						if (event.eventType === "step") {
							const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
							if (parsed.success) {
								return <StepRow event={event} key={event.id} payload={parsed.data} />;
							}
						}
						return <LifecycleRow event={event} key={event.id} />;
					})}
				</div>
			)}
		</div>
	);
}

export interface FastPathModelAttribution {
	readonly modelId: string;
	readonly providerId: string;
	readonly source?: ModelRoutingSource | undefined;
}

interface GoalFastPathModelHeaderProps {
	readonly events: readonly GoalEvent[];
	readonly routing?: ModelRoutingView | undefined;
}

function findDecisionFastRole(routing: ModelRoutingView | undefined): ModelRoleRouting | undefined {
	return routing?.roles.find((role) => role.capability === "decision.fast");
}

export function resolveFastPathModelAttribution(
	props: GoalFastPathModelHeaderProps,
): FastPathModelAttribution | undefined {
	for (let index = props.events.length - 1; index >= 0; index -= 1) {
		const event = props.events[index];
		if (event?.eventType !== "step") continue;
		const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
		if (!parsed.success || parsed.data.source !== "fast_path") continue;
		if (parsed.data.providerId === undefined || parsed.data.modelId === undefined) continue;
		return {
			modelId: parsed.data.modelId,
			providerId: parsed.data.providerId,
			...(parsed.data.modelSource === undefined ? {} : { source: parsed.data.modelSource }),
		};
	}
	const resolved = findDecisionFastRole(props.routing)?.resolved;
	if (resolved === undefined || resolved.source === "native" || resolved.source === "unresolved") {
		return undefined;
	}
	return {
		modelId: resolved.modelId,
		providerId: resolved.providerId,
		source: resolved.source,
	};
}

export function GoalFastPathModelHeader(props: GoalFastPathModelHeaderProps) {
	const resolved = resolveFastPathModelAttribution(props);
	return (
		<div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
			<Zap aria-hidden="true" className="size-3 text-primary" />
			<span>{m.goals_fast_path_model()}:</span>
			{resolved === undefined ? (
				<span>{m.goals_fast_path_model_unconfigured()}</span>
			) : (
				<span className="text-foreground">
					{resolved.providerId}/{resolved.modelId}
					{resolved.source === undefined ? "" : ` · ${resolved.source}`}
				</span>
			)}
		</div>
	);
}
