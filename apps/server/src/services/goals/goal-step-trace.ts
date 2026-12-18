import {
	GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES,
	GOAL_STEP_EVENT_SUMMARY_MAX_CHARS,
	goalStepEventPayloadSchema,
	type GoalEvent,
	type GoalStepEventPayload,
	type GoalStepEventSource,
	type GoalStepModelRole,
	type GoalStepModelSource,
	type ModelRoutingSource,
} from "@tsukaima/contracts";
import type { FastDecisionModelTarget } from "./fast-decision-client.ts";
import type { GoalRepository } from "./goal-repository.ts";
import type { GoalToolActivityEvent } from "./goal-tool-activity.ts";

export type GoalStepTraceInput = Omit<GoalStepEventPayload, "index" | "summary"> & {
	readonly summary: string;
};

const DEVICE_TOOL_NAME = /^(?:device-control\.|device_)/u;

const INLINE_IMAGE_DATA =
	/data:[^\s"']+;base64,[A-Za-z0-9+/=]+|blob:[^\s"']+|[A-Za-z0-9+/]{96,}={0,2}/giu;

export function sanitizeGoalStepSummary(raw: string, fallback = "step"): string {
	const normalized = raw.replace(INLINE_IMAGE_DATA, "[redacted]").replace(/\s+/gu, " ").trim();
	return (normalized.length > 0 ? normalized : fallback).slice(
		0,
		GOAL_STEP_EVENT_SUMMARY_MAX_CHARS,
	);
}

function optionalText(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim().slice(0, max);
	return trimmed.length > 0 ? trimmed : undefined;
}

function optionalCount(value: number | undefined, max: number): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return undefined;
	return Math.min(max, Math.max(0, Math.round(value)));
}

function goalStepModelSource(
	source: ModelRoutingSource | undefined,
): GoalStepModelSource | undefined {
	if (source === undefined || source === "unresolved") return undefined;
	return source;
}

function payloadBytes(payload: Record<string, unknown>): number {
	return new TextEncoder().encode(JSON.stringify(payload)).byteLength;
}

function normalizeGoalStepPayload(input: GoalStepTraceInput, index: number): GoalStepEventPayload {
	const summary = sanitizeGoalStepSummary(input.summary, input.kind);
	const candidate: Record<string, unknown> = {
		durationMs: optionalCount(input.durationMs, 86_400_000) ?? 0,
		index,
		kind: input.kind,
		source: input.source,
		summary,
	};
	const add = (key: string, value: unknown): void => {
		if (value !== undefined) candidate[key] = value;
	};
	add("errorCode", optionalText(input.errorCode, 128));
	add("exitReason", input.exitReason);
	add("inputTokens", optionalCount(input.inputTokens, 100_000_000));
	add("modelId", optionalText(input.modelId, 128));
	add("modelRole", input.modelRole);
	add("modelSource", input.modelSource);
	add("ok", input.ok);
	add("outputTokens", optionalCount(input.outputTokens, 100_000_000));
	add("providerId", optionalText(input.providerId, 128));
	add("recovery", input.recovery);
	const screenshotRef = optionalText(input.screenshotRef, 128);
	if (screenshotRef !== undefined && !/^data:|^blob:|;base64,/iu.test(screenshotRef)) {
		add("screenshotRef", screenshotRef);
	}
	add("toolName", optionalText(input.toolName, 128));

	const droppable = [
		"screenshotRef",
		"modelRole",
		"providerId",
		"modelId",
		"modelSource",
		"errorCode",
		"toolName",
		"inputTokens",
		"outputTokens",
	];
	while (payloadBytes(candidate) > GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES && droppable.length > 0) {
		delete candidate[droppable.shift()!];
	}
	if (payloadBytes(candidate) > GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES) {
		candidate.summary = summary.slice(0, 80);
	}
	return goalStepEventPayloadSchema.parse(candidate);
}

export interface GoalStepModelTraceFields {
	readonly modelId?: string | undefined;
	readonly modelRole: GoalStepModelRole;
	readonly modelSource?: GoalStepModelSource | undefined;
	readonly providerId?: string | undefined;
}

export function goalStepModelTraceFields(
	modelRole: GoalStepModelRole,
	target:
		| {
				readonly modelId?: string | undefined;
				readonly providerId?: string | undefined;
				readonly source?: ModelRoutingSource | undefined;
		  }
		| undefined,
): GoalStepModelTraceFields {
	const providerId = optionalText(target?.providerId, 128);
	const modelId = optionalText(target?.modelId, 128);
	const modelSource = goalStepModelSource(target?.source);
	return {
		modelRole,
		...(providerId === undefined ? {} : { providerId }),
		...(modelId === undefined ? {} : { modelId }),
		...(modelSource === undefined ? {} : { modelSource }),
	};
}

export function fastPathModelTraceFields(
	target: FastDecisionModelTarget | undefined,
): GoalStepModelTraceFields {
	return goalStepModelTraceFields("decision.fast", target);
}

export function plannerToolTraceInput(
	activity: GoalToolActivityEvent,
): GoalStepTraceInput | undefined {
	if (activity.phase !== "finished") return undefined;
	const toolName = optionalText(activity.toolName, 128);
	// The bridge reports the plugin's canonical name (`device-control.act`), not the model-facing
	// alias (`device_act`); accept both so the trace does not silently drop every tool call.
	if (toolName === undefined || !DEVICE_TOOL_NAME.test(toolName)) return undefined;
	const ok = activity.ok === true;
	const errorCode = ok ? undefined : (optionalText(activity.errorCode, 128) ?? "tool_failed");
	return {
		durationMs: Math.max(0, Math.round(activity.durationMs ?? 0)),
		...(errorCode === undefined ? {} : { errorCode }),
		kind: "tool",
		ok,
		source: "planner",
		summary: `${toolName} ${ok ? "completed" : `failed (${errorCode ?? "tool_failed"})`}`,
		toolName,
	};
}

export function forwardGoalToolActivity(
	listener: (activity?: GoalToolActivityEvent) => void,
	trace: (input: GoalStepTraceInput) => void,
): (activity?: GoalToolActivityEvent) => void {
	return (activity) => {
		listener(activity);
		if (activity === undefined) return;
		const input = plannerToolTraceInput(activity);
		if (input !== undefined) trace(input);
	};
}

/**
 * Assigns per-source monotonic indices and persists normalized step events through the
 * non-version-bumping repository path. Trace persistence is best-effort so an observability
 * failure cannot fail a running Goal.
 */
export class GoalStepTracer {
	private readonly counters = new Map<string, Record<GoalStepEventSource, number>>();
	private readonly repo: GoalRepository;

	constructor(repo: GoalRepository) {
		this.repo = repo;
	}

	record(goalId: string, input: GoalStepTraceInput): GoalEvent | undefined {
		try {
			const counters = this.#countersFor(goalId);
			const payload = normalizeGoalStepPayload(input, counters[input.source] + 1);
			const { event } = this.repo.appendStepEvent(goalId, payload);
			counters[input.source] = payload.index;
			return event;
		} catch {
			return undefined;
		}
	}

	recorder(
		goalId: string,
		onEvent: (event: GoalEvent) => void,
	): (input: GoalStepTraceInput) => void {
		return (input) => {
			const event = this.record(goalId, input);
			if (event !== undefined) onEvent(event);
		};
	}

	clear(goalId: string): void {
		this.counters.delete(goalId);
	}

	#countersFor(goalId: string): Record<GoalStepEventSource, number> {
		const existing = this.counters.get(goalId);
		if (existing !== undefined) return existing;
		const created = this.repo.latestStepIndices(goalId);
		this.counters.set(goalId, created);
		return created;
	}
}
