import type { UpgradeRecord } from "@tsukaima/contracts";
import type { StatusKey } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export function formatUptime(startedAtIso: string | undefined, nowMs = Date.now()): string | null {
	if (startedAtIso === undefined) return null;
	const startedMs = Date.parse(startedAtIso);
	if (!Number.isFinite(startedMs) || startedMs > nowMs) return null;
	const totalMinutes = Math.floor((nowMs - startedMs) / 60_000);
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		return m.settings_system_duration_days_hours({
			days: String(days),
			hours: String(hours),
		});
	}
	if (hours > 0) {
		return m.settings_system_duration_hours_minutes({
			hours: String(hours),
			minutes: String(minutes),
		});
	}
	return m.settings_system_duration_minutes({ minutes: String(Math.max(1, minutes)) });
}

export function runningTasksWarning(count: number): string | null {
	if (count <= 0) return null;
	return count === 1
		? m.settings_system_running_tasks_one({ count: "1" })
		: m.settings_system_running_tasks_other({ count: String(count) });
}

/** ST-12 mapping for UpgradeRecord status. */
export function upgradeStatusKey(status: UpgradeRecord["status"]): StatusKey {
	switch (status) {
		case "running":
		case "merging":
		case "restarting":
			return "run";
		case "ready":
			return "wait";
		case "completed":
			return "ok";
		case "cancelled":
			return "off";
		case "failed":
		default:
			return "bad";
	}
}

/** ST-12 mapping for server health lifecycle state. */
export function healthLifecycleStatusKey(state: string): StatusKey {
	switch (state) {
		case "starting":
			return "run";
		case "ready":
			return "on";
		case "maintenance":
			return "pause";
		case "degraded":
			return "unknown";
		case "failed":
		default:
			return "bad";
	}
}
