import type {
	AgentLinkStatus,
	AgentTaskStatus,
	DeliveryStatus,
	GoalStatus,
	McpServerState,
	MemoryStatus,
	PluginStatusLevel,
	RequestRow,
	RunSegmentStatus,
	ScheduleOccurrenceStatus,
	ScheduleStatus,
	UpgradeRecordStatus,
	WorkspaceTaskStatus,
	healthStateSchema,
} from "@tsukaima/contracts";
import type { StatusKey } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export type HealthState = (typeof healthStateSchema.options)[number];
export type ContactRequestStatus = RequestRow["status"];

export type StatusSpecificLabelKey =
	| "skipped"
	| "timed_out"
	| "rejected"
	| "interrupted"
	| "expired"
	| "revoked"
	| "degraded"
	| "maintenance"
	| "auth_required"
	| "disconnected";

export interface StatusSpec {
	readonly state: StatusKey;
	readonly labelKey?: StatusSpecificLabelKey;
}

export interface StatusPresentation {
	readonly state: StatusKey;
	readonly label?: string;
}

export const GOAL_STATUS_MAP: Readonly<Record<GoalStatus, StatusSpec>> = {
	pending: { state: "queue" },
	running: { state: "run" },
	waiting: { state: "run" },
	cancelling: { state: "run" },
	needs_attention: { state: "wait" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	paused: { state: "pause" },
	cancelled: { state: "off" },
};

export const AGENT_TASK_STATUS_MAP: Readonly<Record<AgentTaskStatus, StatusSpec>> = {
	queued: { state: "queue" },
	running: { state: "run" },
	waiting_input: { state: "wait" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	timed_out: { state: "bad", labelKey: "timed_out" },
	cancelled: { state: "off" },
	uncertain: { state: "unknown" },
};

export const SCHEDULE_STATUS_MAP: Readonly<Record<ScheduleStatus, StatusSpec>> = {
	active: { state: "plan" },
	paused: { state: "pause" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	cancelled: { state: "off" },
};

export const SCHEDULE_OCCURRENCE_STATUS_MAP: Readonly<
	Record<ScheduleOccurrenceStatus, StatusSpec>
> = {
	pending: { state: "queue" },
	claimed: { state: "run" },
	running: { state: "run" },
	succeeded: { state: "ok" },
	failed: { state: "bad" },
	skipped: { state: "off", labelKey: "skipped" },
	cancelled: { state: "off" },
	uncertain: { state: "unknown" },
};

export const WORKSPACE_TASK_STATUS_MAP: Readonly<Record<WorkspaceTaskStatus, StatusSpec>> = {
	pending: { state: "queue" },
	approved: { state: "queue" },
	in_progress: { state: "run" },
	deploying: { state: "run" },
	awaiting_approval: { state: "wait" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	cancelled: { state: "off" },
};

export const RUN_SEGMENT_STATUS_MAP: Readonly<Record<RunSegmentStatus, StatusSpec>> = {
	running: { state: "run" },
	completed: { state: "ok" },
	steered: { state: "ok" },
	failed: { state: "bad" },
	interrupted: { state: "pause", labelKey: "interrupted" },
	suppressed: { state: "off" },
};

export const AGENT_LINK_STATUS_MAP: Readonly<Record<AgentLinkStatus, StatusSpec>> = {
	active: { state: "run" },
	paused_awaiting_user: { state: "wait" },
	waiting_for_parent: { state: "queue" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	cancelled: { state: "off" },
};

export const CONTACT_REQUEST_STATUS_MAP: Readonly<Record<ContactRequestStatus, StatusSpec>> = {
	pending: { state: "wait" },
	approved: { state: "ok" },
	rejected: { state: "off", labelKey: "rejected" },
	failed: { state: "bad" },
	uncertain: { state: "unknown" },
};

export const UPGRADE_RECORD_STATUS_MAP: Readonly<Record<UpgradeRecordStatus, StatusSpec>> = {
	running: { state: "run" },
	merging: { state: "run" },
	restarting: { state: "run" },
	ready: { state: "wait" },
	completed: { state: "ok" },
	failed: { state: "bad" },
	cancelled: { state: "off" },
};

export const MCP_SERVER_STATE_MAP: Readonly<Record<McpServerState, StatusSpec>> = {
	connecting: { state: "run" },
	auth_required: { state: "wait", labelKey: "auth_required" },
	connected: { state: "on" },
	error: { state: "bad" },
	disconnected: { state: "off", labelKey: "disconnected" },
};

export const HEALTH_STATE_MAP: Readonly<Record<HealthState, StatusSpec>> = {
	starting: { state: "run" },
	ready: { state: "on" },
	failed: { state: "bad" },
	maintenance: { state: "pause", labelKey: "maintenance" },
	degraded: { state: "unknown", labelKey: "degraded" },
};

export const PLUGIN_STATUS_LEVEL_MAP: Readonly<Record<PluginStatusLevel, StatusSpec>> = {
	ok: { state: "on" },
	warning: { state: "wait" },
	error: { state: "bad" },
	unknown: { state: "unknown" },
};

export const DELIVERY_STATUS_MAP: Readonly<Record<DeliveryStatus, StatusSpec | null>> = {
	received: null,
	accepted: null,
	sent: null,
	pending: { state: "queue" },
	failed: { state: "bad" },
	uncertain: { state: "unknown" },
};

export const MEMORY_STATUS_MAP: Readonly<Record<MemoryStatus, StatusSpec | null>> = {
	active: null,
	pending: { state: "wait" },
	rejected: { state: "off", labelKey: "rejected" },
	expired: { state: "off", labelKey: "expired" },
	revoked: { state: "off", labelKey: "revoked" },
};

function specificLabel(labelKey: StatusSpecificLabelKey): string {
	switch (labelKey) {
		case "skipped":
			return m.ui_status_label_skipped();
		case "timed_out":
			return m.ui_status_label_timed_out();
		case "rejected":
			return m.ui_status_label_rejected();
		case "interrupted":
			return m.ui_status_label_interrupted();
		case "expired":
			return m.ui_status_label_expired();
		case "revoked":
			return m.ui_status_label_revoked();
		case "degraded":
			return m.ui_status_label_degraded();
		case "maintenance":
			return m.ui_status_label_maintenance();
		case "auth_required":
			return m.ui_status_label_auth_required();
		case "disconnected":
			return m.ui_status_label_disconnected();
	}
}

function resolveSpec(spec: StatusSpec | null): StatusPresentation | null {
	if (spec === null) return null;
	if (spec.labelKey === undefined) return { state: spec.state };
	return { state: spec.state, label: specificLabel(spec.labelKey) };
}

export function statusFromGoal(status: GoalStatus): StatusPresentation {
	return resolveSpec(GOAL_STATUS_MAP[status])!;
}

export function statusFromAgentTask(status: AgentTaskStatus): StatusPresentation {
	return resolveSpec(AGENT_TASK_STATUS_MAP[status])!;
}

export function statusFromSchedule(status: ScheduleStatus): StatusPresentation {
	return resolveSpec(SCHEDULE_STATUS_MAP[status])!;
}

export function statusFromScheduleOccurrence(status: ScheduleOccurrenceStatus): StatusPresentation {
	return resolveSpec(SCHEDULE_OCCURRENCE_STATUS_MAP[status])!;
}

export function statusFromWorkspaceTask(status: WorkspaceTaskStatus): StatusPresentation {
	return resolveSpec(WORKSPACE_TASK_STATUS_MAP[status])!;
}

export function statusFromRunSegment(status: RunSegmentStatus): StatusPresentation {
	return resolveSpec(RUN_SEGMENT_STATUS_MAP[status])!;
}

export function statusFromAgentLink(status: AgentLinkStatus): StatusPresentation {
	return resolveSpec(AGENT_LINK_STATUS_MAP[status])!;
}

export function statusFromContactRequest(status: ContactRequestStatus): StatusPresentation {
	return resolveSpec(CONTACT_REQUEST_STATUS_MAP[status])!;
}

export function statusFromUpgradeRecord(status: UpgradeRecordStatus): StatusPresentation {
	return resolveSpec(UPGRADE_RECORD_STATUS_MAP[status])!;
}

export function statusFromMcpServer(state: McpServerState): StatusPresentation {
	return resolveSpec(MCP_SERVER_STATE_MAP[state])!;
}

export function statusFromHealth(state: HealthState): StatusPresentation {
	return resolveSpec(HEALTH_STATE_MAP[state])!;
}

export function statusFromPluginLevel(
	level: PluginStatusLevel,
	options?: { readonly enabled?: boolean; readonly reported?: boolean },
): StatusPresentation | null {
	if (options?.enabled === false) return null;
	if (level === "unknown" && options?.reported === false) return null;
	return resolveSpec(PLUGIN_STATUS_LEVEL_MAP[level]);
}

export function statusFromDelivery(status: DeliveryStatus): StatusPresentation | null {
	return resolveSpec(DELIVERY_STATUS_MAP[status]);
}

export function statusFromMemory(status: MemoryStatus): StatusPresentation | null {
	return resolveSpec(MEMORY_STATUS_MAP[status]);
}
