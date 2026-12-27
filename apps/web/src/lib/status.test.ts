import { describe, expect, mock, test } from "bun:test";
import {
	agentLinkStatusSchema,
	agentTaskStatusSchema,
	deliveryStatusSchema,
	goalStatusSchema,
	healthStateSchema,
	mcpServerStateSchema,
	memoryStatusSchema,
	pluginStatusLevelSchema,
	requestRowSchema,
	runSegmentStatusSchema,
	scheduleOccurrenceStatusSchema,
	scheduleStatusSchema,
	upgradeRecordStatusSchema,
	workspaceTaskStatusSchema,
} from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: {
		ui_status_label_skipped: () => "Skipped",
		ui_status_label_timed_out: () => "Timed out",
		ui_status_label_rejected: () => "Rejected",
		ui_status_label_interrupted: () => "Interrupted",
		ui_status_label_expired: () => "Expired",
		ui_status_label_revoked: () => "Revoked",
		ui_status_label_degraded: () => "Degraded",
		ui_status_label_maintenance: () => "Maintenance",
		ui_status_label_auth_required: () => "Sign-in needed",
		ui_status_label_disconnected: () => "Disconnected",
	},
}));

const {
	statusFromAgentLink,
	statusFromAgentTask,
	statusFromContactRequest,
	statusFromDelivery,
	statusFromGoal,
	statusFromHealth,
	statusFromMcpServer,
	statusFromMemory,
	statusFromPluginLevel,
	statusFromRunSegment,
	statusFromSchedule,
	statusFromScheduleOccurrence,
	statusFromUpgradeRecord,
	statusFromWorkspaceTask,
} = await import("./status");

const contactRequestStatusSchema = requestRowSchema.shape.status;

describe("ST-12 status mapping", () => {
	test("maps every GoalStatus value", () => {
		const expected = {
			pending: { state: "queue" },
			running: { state: "run" },
			waiting: { state: "run" },
			cancelling: { state: "run" },
			needs_attention: { state: "wait" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			paused: { state: "pause" },
			cancelled: { state: "off" },
		} as const;
		for (const value of goalStatusSchema.options) {
			expect(statusFromGoal(value)).toEqual(expected[value]);
		}
	});

	test("maps every AgentTaskStatus value", () => {
		const expected = {
			queued: { state: "queue" },
			running: { state: "run" },
			waiting_input: { state: "wait" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			timed_out: { state: "bad", label: "Timed out" },
			cancelled: { state: "off" },
			uncertain: { state: "unknown" },
		} as const;
		for (const value of agentTaskStatusSchema.options) {
			expect(statusFromAgentTask(value)).toEqual(expected[value]);
		}
	});

	test("maps every ScheduleStatus value", () => {
		const expected = {
			active: { state: "plan" },
			paused: { state: "pause" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			cancelled: { state: "off" },
		} as const;
		for (const value of scheduleStatusSchema.options) {
			expect(statusFromSchedule(value)).toEqual(expected[value]);
		}
	});

	test("maps every ScheduleOccurrenceStatus value", () => {
		const expected = {
			pending: { state: "queue" },
			claimed: { state: "run" },
			running: { state: "run" },
			succeeded: { state: "ok" },
			failed: { state: "bad" },
			skipped: { state: "off", label: "Skipped" },
			cancelled: { state: "off" },
			uncertain: { state: "unknown" },
		} as const;
		for (const value of scheduleOccurrenceStatusSchema.options) {
			expect(statusFromScheduleOccurrence(value)).toEqual(expected[value]);
		}
	});

	test("maps every WorkspaceTaskStatus value", () => {
		const expected = {
			pending: { state: "queue" },
			approved: { state: "queue" },
			in_progress: { state: "run" },
			deploying: { state: "run" },
			awaiting_approval: { state: "wait" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			cancelled: { state: "off" },
		} as const;
		for (const value of workspaceTaskStatusSchema.options) {
			expect(statusFromWorkspaceTask(value)).toEqual(expected[value]);
		}
	});

	test("maps every RunSegmentStatus value", () => {
		const expected = {
			running: { state: "run" },
			completed: { state: "ok" },
			steered: { state: "ok" },
			failed: { state: "bad" },
			interrupted: { state: "pause", label: "Interrupted" },
			suppressed: { state: "off" },
		} as const;
		for (const value of runSegmentStatusSchema.options) {
			expect(statusFromRunSegment(value)).toEqual(expected[value]);
		}
	});

	test("maps every AgentLinkStatus value", () => {
		const expected = {
			active: { state: "run" },
			paused_awaiting_user: { state: "wait" },
			waiting_for_parent: { state: "queue" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			cancelled: { state: "off" },
		} as const;
		for (const value of agentLinkStatusSchema.options) {
			expect(statusFromAgentLink(value)).toEqual(expected[value]);
		}
	});

	test("maps every contact request status value", () => {
		const expected = {
			pending: { state: "wait" },
			approved: { state: "ok" },
			rejected: { state: "off", label: "Rejected" },
			failed: { state: "bad" },
			uncertain: { state: "unknown" },
		} as const;
		for (const value of contactRequestStatusSchema.options) {
			expect(statusFromContactRequest(value)).toEqual(expected[value]);
		}
	});

	test("maps every UpgradeRecordStatus value", () => {
		const expected = {
			running: { state: "run" },
			merging: { state: "run" },
			restarting: { state: "run" },
			ready: { state: "wait" },
			completed: { state: "ok" },
			failed: { state: "bad" },
			cancelled: { state: "off" },
		} as const;
		for (const value of upgradeRecordStatusSchema.options) {
			expect(statusFromUpgradeRecord(value)).toEqual(expected[value]);
		}
	});

	test("maps every McpServerState value", () => {
		const expected = {
			connecting: { state: "run" },
			auth_required: { state: "wait", label: "Sign-in needed" },
			connected: { state: "on" },
			error: { state: "bad" },
			disconnected: { state: "off", label: "Disconnected" },
		} as const;
		for (const value of mcpServerStateSchema.options) {
			expect(statusFromMcpServer(value)).toEqual(expected[value]);
		}
	});

	test("maps every HealthState value", () => {
		const expected = {
			starting: { state: "run" },
			ready: { state: "on" },
			failed: { state: "bad" },
			maintenance: { state: "pause", label: "Maintenance" },
			degraded: { state: "unknown", label: "Degraded" },
		} as const;
		for (const value of healthStateSchema.options) {
			expect(statusFromHealth(value)).toEqual(expected[value]);
		}
	});

	test("maps every PluginStatusLevel value and ST-13 suppressions", () => {
		const expected = {
			ok: { state: "on" },
			warning: { state: "wait" },
			error: { state: "bad" },
			unknown: { state: "unknown" },
		} as const;
		for (const value of pluginStatusLevelSchema.options) {
			expect(statusFromPluginLevel(value)).toEqual(expected[value]);
			expect(statusFromPluginLevel(value, { enabled: false })).toBeNull();
		}
		expect(statusFromPluginLevel("unknown", { reported: false })).toBeNull();
		expect(statusFromPluginLevel("unknown", { reported: true })).toEqual({ state: "unknown" });
	});

	test("maps every DeliveryStatus value and hides received/accepted/sent per ST-13", () => {
		const expected = {
			received: null,
			accepted: null,
			sent: null,
			pending: { state: "queue" },
			failed: { state: "bad" },
			uncertain: { state: "unknown" },
		} as const;
		for (const value of deliveryStatusSchema.options) {
			expect(statusFromDelivery(value)).toEqual(expected[value]);
		}
	});

	test("maps every MemoryStatus value and hides active per ST-13", () => {
		const expected = {
			active: null,
			pending: { state: "wait" },
			rejected: { state: "off", label: "Rejected" },
			expired: { state: "off", label: "Expired" },
			revoked: { state: "off", label: "Revoked" },
		} as const;
		for (const value of memoryStatusSchema.options) {
			expect(statusFromMemory(value)).toEqual(expected[value]);
		}
	});
});
