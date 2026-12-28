import type {
	ScheduleActionKind,
	ScheduleCatchUp,
	ScheduleDetail,
	ScheduleRecurrence,
} from "@tsukaima/contracts";

export type WhenKind = "once" | "interval" | "daily" | "weekly";

export const COMMON_TIME_ZONES = [
	"UTC",
	"Asia/Shanghai",
	"Asia/Tokyo",
	"Asia/Singapore",
	"Europe/London",
	"Europe/Berlin",
	"America/New_York",
	"America/Chicago",
	"America/Los_Angeles",
] as const;

export interface ScheduleDraft {
	readonly title: string;
	readonly prompt: string;
	readonly targetSessionId: string;
	readonly actionKind: ScheduleActionKind;
	readonly whenKind: WhenKind;
	readonly onceDate: string;
	readonly onceTime: string;
	readonly everyMinutes: number;
	readonly untilDate: string;
	readonly startDate: string;
	readonly localTime: string;
	readonly daysOfWeek: readonly number[];
	readonly catchUp: ScheduleCatchUp;
	readonly respectQuietHours: boolean;
	readonly timeZone: string;
}

export function defaultDateParts(offsetMs = 3_600_000): { date: string; time: string } {
	const d = new Date(Date.now() + offsetMs);
	const y = d.getFullYear();
	const mo = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	const h = String(d.getHours()).padStart(2, "0");
	const mi = String(d.getMinutes()).padStart(2, "0");
	return { date: `${y}-${mo}-${day}`, time: `${h}:${mi}` };
}

export function isoToLocalParts(iso: string): { date: string; time: string } {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return defaultDateParts();
	const y = d.getFullYear();
	const mo = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	const h = String(d.getHours()).padStart(2, "0");
	const mi = String(d.getMinutes()).padStart(2, "0");
	return { date: `${y}-${mo}-${day}`, time: `${h}:${mi}` };
}

export function buildInitialScheduleDraft(
	source: ScheduleDetail | undefined,
	initialSessionId: string | undefined,
): ScheduleDraft {
	const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const defaults = defaultDateParts();
	const today = defaultDateParts(0).date;
	if (!source) {
		return {
			title: "",
			prompt: "",
			targetSessionId: initialSessionId ?? "",
			actionKind: "agent_turn",
			whenKind: "daily",
			onceDate: defaults.date,
			onceTime: defaults.time,
			everyMinutes: 60,
			untilDate: "",
			startDate: today,
			localTime: "09:00",
			daysOfWeek: [1, 2, 3, 4, 5],
			catchUp: "latest",
			respectQuietHours: false,
			timeZone: browserTz,
		};
	}
	const rec = source.recurrence;
	const whenKind: WhenKind =
		rec.kind === "once"
			? "once"
			: rec.kind === "interval"
				? "interval"
				: rec.daysOfWeek && rec.daysOfWeek.length > 0 && rec.daysOfWeek.length < 7
					? "weekly"
					: "daily";
	const onceParts = rec.kind === "once" ? isoToLocalParts(rec.at) : defaults;
	const untilDate = rec.kind !== "once" && rec.until ? isoToLocalParts(rec.until).date : "";
	return {
		title: source.title,
		prompt: source.prompt,
		targetSessionId: source.targetSessionId,
		actionKind: source.actionKind,
		whenKind,
		onceDate: onceParts.date,
		onceTime: onceParts.time,
		everyMinutes: rec.kind === "interval" ? Math.max(1, Math.round(rec.everyMs / 60_000)) : 60,
		untilDate,
		startDate: rec.kind === "calendar" ? rec.startDate : today,
		localTime: rec.kind === "calendar" ? rec.time : "09:00",
		daysOfWeek:
			rec.kind === "calendar" && rec.daysOfWeek && rec.daysOfWeek.length > 0
				? [...rec.daysOfWeek].toSorted((a, b) => a - b)
				: [1, 2, 3, 4, 5],
		catchUp: source.catchUp,
		respectQuietHours: source.respectQuietHours,
		timeZone: source.timeZone,
	};
}

export function buildScheduleRecurrence(draft: ScheduleDraft): ScheduleRecurrence | null {
	const untilIso =
		draft.untilDate.trim().length > 0
			? new Date(`${draft.untilDate}T23:59:59`).toISOString()
			: undefined;

	if (draft.whenKind === "once") {
		const dt = new Date(`${draft.onceDate}T${draft.onceTime}:00`);
		if (Number.isNaN(dt.getTime())) return null;
		return { kind: "once", at: dt.toISOString() };
	}
	if (draft.whenKind === "interval") {
		if (!Number.isFinite(draft.everyMinutes) || draft.everyMinutes < 1) return null;
		return {
			kind: "interval",
			anchorAt: new Date().toISOString(),
			everyMs: Math.round(draft.everyMinutes) * 60_000,
			...(untilIso ? { until: untilIso } : {}),
		};
	}
	if (!draft.startDate || !/^\d{2}:\d{2}$/u.test(draft.localTime)) return null;
	if (draft.whenKind === "weekly") {
		if (draft.daysOfWeek.length === 0) return null;
		return {
			kind: "calendar",
			startDate: draft.startDate,
			time: draft.localTime,
			daysOfWeek: [...draft.daysOfWeek].toSorted((a, b) => a - b),
			...(untilIso ? { until: untilIso } : {}),
		};
	}
	return {
		kind: "calendar",
		startDate: draft.startDate,
		time: draft.localTime,
		...(untilIso ? { until: untilIso } : {}),
	};
}

export function scheduleDraftEqual(a: ScheduleDraft, b: ScheduleDraft): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
