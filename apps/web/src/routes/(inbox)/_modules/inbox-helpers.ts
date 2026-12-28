import type {
	GoalEventType,
	InboxContext,
	InboxGoalItem,
	InboxHandled,
	InboxHandledOutcome,
	InboxItem,
	InboxKind,
	InboxTaskItem,
} from "@tsukaima/contracts";
import {
	ArrowUpCircle,
	Brain,
	CircleCheck,
	Image,
	MessageCircleQuestion,
	SquareTerminal,
	Target,
	UserPlus,
	Users,
	type LucideIcon,
} from "lucide-react";
import { m } from "@/paraglide/messages";

export type InboxKindFilter = "all" | "approval" | "request";

export function parseInboxKindSearch(raw: unknown): InboxKindFilter {
	if (raw === "approval" || raw === "request") return raw;
	return "all";
}

export function startOfLocalDayIso(now: Date = new Date()): string {
	const start = new Date(now.getTime());
	start.setHours(0, 0, 0, 0);
	return start.toISOString();
}

function epochOrInfinity(iso: string | null): number {
	if (iso === null) return Number.POSITIVE_INFINITY;
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function epochOrZero(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Deterministic ordering within a group (P-IN-04):
 * items with `expiresAt` appear first (soonest expiry first), then oldest `since` first.
 */
export function compareInboxItemsInGroup(left: InboxItem, right: InboxItem): number {
	const leftExp = epochOrInfinity(left.expiresAt);
	const rightExp = epochOrInfinity(right.expiresAt);
	const leftHasExp = Number.isFinite(leftExp);
	const rightHasExp = Number.isFinite(rightExp);
	if (leftHasExp !== rightHasExp) return leftHasExp ? -1 : 1;
	if (leftHasExp && rightHasExp && leftExp !== rightExp) return leftExp - rightExp;
	const leftSince = epochOrZero(left.since);
	const rightSince = epochOrZero(right.since);
	if (leftSince !== rightSince) return leftSince - rightSince;
	return left.id.localeCompare(right.id);
}

export function countInboxKinds(items: readonly InboxItem[]): {
	readonly all: number;
	readonly approval: number;
	readonly request: number;
} {
	let approval = 0;
	let request = 0;
	for (const item of items) {
		if (item.kind === "approval") approval += 1;
		else if (item.kind === "request") request += 1;
	}
	return { all: items.length, approval, request };
}

/**
 * Filter open items by chip (P-IN-03). Memory reviews (`kind: "review"`) appear under `all` only.
 */
export function filterInboxItems(
	items: readonly InboxItem[],
	filter: InboxKindFilter,
): InboxItem[] {
	if (filter === "all") return [...items];
	return items.filter((item) => item.kind === (filter as InboxKind));
}

export function partitionInboxItems(items: readonly InboxItem[]): {
	readonly blocking: InboxItem[];
	readonly later: InboxItem[];
} {
	const blocking = items.filter((item) => item.blocking).toSorted(compareInboxItemsInGroup);
	const later = items.filter((item) => !item.blocking).toSorted(compareInboxItemsInGroup);
	return { blocking, later };
}

export function isCompactCardEligible(
	item: InboxItem,
): item is
	| (InboxTaskItem & { readonly kind: "approval" })
	| Extract<InboxItem, { source: "voice" }> {
	return (item.source === "task" && item.kind === "approval") || item.source === "voice";
}

/**
 * Next item for `J` shortcut (KB-07): stops at the last item instead of wrapping or moving backward.
 */
export function nextOpenItemId(items: readonly InboxItem[], currentId: string): string | null {
	if (items.length === 0) return null;
	const index = items.findIndex((item) => item.id === currentId);
	if (index === -1) return items[0]?.id ?? null;
	return items[index + 1]?.id ?? null;
}

/**
 * Item to select after answering `answeredId` (P-IN-07):
 * picks the item after it in list order, else the one before it, else `null`.
 */
export function afterAnswerItemId(items: readonly InboxItem[], answeredId: string): string | null {
	if (items.length === 0) return null;
	const index = items.findIndex((item) => item.id === answeredId);
	if (index === -1) return items[0]?.id ?? null;
	return items[index + 1]?.id ?? items[index - 1]?.id ?? null;
}

/**
 * Waiting time format per P-IN-20: seconds under a minute, then whole minutes, then hours and minutes.
 */
export function formatInboxDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
	if (totalSeconds < 60) {
		return m.inbox_duration_seconds({ seconds: totalSeconds });
	}
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) {
		return m.inbox_duration_minutes({ minutes: totalMinutes });
	}
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return m.inbox_duration_hours_minutes({ hours, minutes });
}

export function resolveGoalLead(goal: InboxGoalItem["goal"]): string {
	const failure = goal.failureReason?.trim();
	if (failure && failure.length > 0) return failure;
	const checkpointReason = goal.checkpoint.lastReason?.trim();
	if (checkpointReason && checkpointReason.length > 0) return checkpointReason;
	return m.inbox_goal_default_lead();
}

export function goalEventLabel(eventType: GoalEventType): string {
	switch (eventType) {
		case "created":
			return m.inbox_goal_event_created();
		case "started":
			return m.inbox_goal_event_started();
		case "progress":
			return m.inbox_goal_event_progress();
		case "step":
			return m.inbox_goal_event_step();
		case "waiting":
			return m.inbox_goal_event_waiting();
		case "observation_requested":
			return m.inbox_goal_event_observation_requested();
		case "action_started":
			return m.inbox_goal_event_action_started();
		case "action_finished":
			return m.inbox_goal_event_action_finished();
		case "watcher_triggered":
			return m.inbox_goal_event_watcher_triggered();
		case "human_intervened":
			return m.inbox_goal_event_human_intervened();
		case "steer_received":
			return m.inbox_goal_event_steer_received();
		case "pause_requested":
			return m.inbox_goal_event_pause_requested();
		case "resume_requested":
			return m.inbox_goal_event_resume_requested();
		case "needs_attention":
			return m.inbox_goal_event_needs_attention();
		case "budget_exhausted":
			return m.inbox_goal_event_budget_exhausted();
		case "completed":
			return m.inbox_goal_event_completed();
		case "failed":
			return m.inbox_goal_event_failed();
		case "cancelled":
			return m.inbox_goal_event_cancelled();
	}
}

export function memoryKindLabel(kind: string): string {
	switch (kind) {
		case "fact":
			return m.inbox_memory_kind_fact();
		case "summary":
			return m.inbox_memory_kind_summary();
		case "setting":
			return m.inbox_memory_kind_setting();
		case "person":
			return m.inbox_memory_kind_person();
		case "preference":
			return m.inbox_memory_kind_preference();
		case "style":
			return m.inbox_memory_kind_style();
		case "glossary":
			return m.inbox_memory_kind_glossary();
		case "todo":
			return m.inbox_memory_kind_todo();
		case "event":
			return m.inbox_memory_kind_event();
		case "relationship":
			return m.inbox_memory_kind_relationship();
		case "observation":
			return m.inbox_memory_kind_observation();
		default:
			return kind;
	}
}

export function formatInboxTime(iso: string, nowMs: number = Date.now(), locale?: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const now = new Date(nowMs);
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((todayStart - dateStart) / (24 * 60 * 60 * 1_000));

	if (dayDiff === 0) {
		return new Intl.DateTimeFormat(locale, {
			hour: "2-digit",
			hourCycle: "h23",
			minute: "2-digit",
		}).format(date);
	}
	if (dayDiff === 1) return m.inbox_time_yesterday();
	if (dayDiff > 1 && dayDiff < 7) {
		return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
	}
	return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date);
}

export function waitingDurationMs(sinceIso: string, nowMs: number): number {
	const sinceMs = Date.parse(sinceIso);
	if (!Number.isFinite(sinceMs)) return 0;
	return Math.max(0, nowMs - sinceMs);
}

export function inboxContextLabel(context: InboxContext): string | null {
	const title = context.chatTitle?.trim() || context.sessionTitle?.trim() || null;
	if (context.surface === "workspace" && title) {
		return m.inbox_context_workspace({ title });
	}
	if (context.surface === "chat" && title) {
		return m.inbox_context_chat({ title });
	}
	if (context.surface === "goal" && title) {
		return m.inbox_context_goal({ title });
	}
	if (context.surface === "maintenance") {
		return title ? m.inbox_context_workspace({ title }) : m.inbox_context_maintenance();
	}
	return title;
}

export function inboxContextShortLabel(context: InboxContext): string | null {
	return context.chatTitle?.trim() || context.sessionTitle?.trim() || null;
}

export function requestDisplayName(
	request: Extract<InboxItem, { source: "request" }>["request"],
): string {
	const name = request.requesterDisplayName?.trim();
	return name && name.length > 0 ? name : request.requesterExternalId;
}

export function requestKindLabel(
	kind: Extract<InboxItem, { source: "request" }>["request"]["kind"],
): string {
	switch (kind) {
		case "friend":
			return m.inbox_request_kind_friend();
		case "group-add":
			return m.inbox_request_kind_join();
		case "group-invite":
			return m.inbox_request_kind_invite();
	}
}

export function inboxItemTitle(item: InboxItem): string {
	switch (item.source) {
		case "task":
			return item.kind === "approval"
				? m.inbox_task_title_approval({ tool: item.toolName })
				: m.inbox_task_title_request({ tool: item.toolName });
		case "voice":
			return m.inbox_voice_title();
		case "goal": {
			const title =
				item.goal.title.trim() ||
				item.goal.objective.trim().split(/\r?\n/u)[0]?.slice(0, 60) ||
				item.goal.id;
			return m.inbox_goal_title({ title });
		}
		case "request": {
			const name = requestDisplayName(item.request);
			if (item.request.kind === "friend") return m.inbox_request_title_friend({ name });
			if (item.request.kind === "group-add") return m.inbox_request_title_join({ name });
			return m.inbox_request_title_invite({ name });
		}
		case "memory":
			return item.total === 1
				? m.inbox_memory_title_one()
				: m.inbox_memory_title({ count: item.total });
		case "upgrade":
			return m.inbox_upgrade_title({ version: item.upgrade.targetVersion });
	}
}

function firstLine(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

export function inboxItemDescription(item: InboxItem, nowMs: number): string {
	switch (item.source) {
		case "task": {
			const ctx = inboxContextLabel(item.context);
			const wait = m.inbox_waiting({
				duration: formatInboxDuration(waitingDurationMs(item.since, nowMs)),
			});
			return ctx ? `${ctx} ${wait}` : firstLine(item.inputRequest.prompt);
		}
		case "voice":
			return item.call.toolName === "realtime_device_act"
				? item.call.arguments.intentSummary
				: m.inbox_voice_lead();
		case "goal":
			return firstLine(resolveGoalLead(item.goal));
		case "request": {
			const comment = item.request.comment?.trim();
			if (comment && comment.length > 0) return firstLine(comment);
			return requestKindLabel(item.request.kind);
		}
		case "memory": {
			const first = item.memories[0]?.summary?.trim();
			return first && first.length > 0 ? firstLine(first) : m.inbox_memory_description_fallback();
		}
		case "upgrade":
			return m.inbox_upgrade_lead({ version: item.upgrade.targetVersion });
	}
}

function taskSchemaRequestsMedia(item: InboxTaskItem): boolean {
	// GAP-03 (`inputRequest.media`) is not in contracts yet; check defensively for media schema shapes.
	const schema = item.inputRequest.schema;
	if (!schema || typeof schema !== "object") return false;
	return Array.isArray((schema as { media?: unknown }).media);
}

/**
 * Icon selection per P-IN-05.
 */
export function inboxItemIcon(item: InboxItem): LucideIcon {
	switch (item.source) {
		case "task":
			if (item.kind === "approval") return SquareTerminal;
			return taskSchemaRequestsMedia(item) ? Image : MessageCircleQuestion;
		case "voice":
			return SquareTerminal;
		case "goal":
			return Target;
		case "request":
			return item.request.kind === "friend" ? UserPlus : Users;
		case "memory":
			return Brain;
		case "upgrade":
			return ArrowUpCircle;
	}
}

export function inboxHandledIcon(): LucideIcon {
	return CircleCheck;
}

export function inboxHandledOutcomeLabel(outcome: InboxHandledOutcome): string {
	switch (outcome) {
		case "allowed":
			return m.inbox_handled_allowed();
		case "denied":
			return m.inbox_handled_denied();
		case "answered":
			return m.inbox_handled_answered();
		case "approved":
			return m.inbox_handled_approved();
		case "rejected":
			return m.inbox_handled_rejected();
	}
}

export function inboxHandledTitle(entry: InboxHandled): string {
	return m.inbox_handled_title({
		outcome: inboxHandledOutcomeLabel(entry.outcome),
		subject: entry.subject,
	});
}

export function extractCommandString(argsSummary: Record<string, unknown>): string | null {
	const command = argsSummary.command;
	if (typeof command === "string" && command.trim().length > 0) return command;
	return null;
}

export function formatArgsBlock(argsSummary: Record<string, unknown>): {
	readonly code: string;
	readonly isCommand: boolean;
} | null {
	const command = extractCommandString(argsSummary);
	if (command !== null) return { code: command, isCommand: true };
	if (Object.keys(argsSummary).length === 0) return null;
	try {
		return { code: JSON.stringify(argsSummary, null, 2), isCommand: false };
	} catch {
		return null;
	}
}

export function splitLeadParagraphs(prompt: string): {
	readonly lead: string;
	readonly rest: string[];
} {
	const normalized = prompt.trim();
	if (normalized.length === 0) return { lead: "", rest: [] };
	const doubleBreak = normalized
		.split(/\r?\n\s*\r?\n/u)
		.map((part) => part.trim())
		.filter(Boolean);
	if (doubleBreak.length > 1) {
		return { lead: doubleBreak[0]!, rest: doubleBreak.slice(1) };
	}
	const singleBreak = normalized
		.split(/\r?\n/u)
		.map((part) => part.trim())
		.filter(Boolean);
	if (singleBreak.length > 1) {
		return { lead: singleBreak[0]!, rest: singleBreak.slice(1) };
	}
	return { lead: normalized, rest: [] };
}

export function taskSideEffectBadge(sideEffect: InboxTaskItem["sideEffect"]): {
	readonly state: "ok" | "wait";
	readonly label: string;
} {
	switch (sideEffect) {
		case "read_only":
			return { state: "ok", label: m.inbox_effect_read_only() };
		case "idempotent_write":
			return { state: "wait", label: m.inbox_effect_idempotent_write() };
		case "mutating":
			return { state: "wait", label: m.inbox_effect_mutating() };
	}
}

export function upgradeModeLabel(mode: "fast_forward" | "workspace" | "image"): string {
	switch (mode) {
		case "fast_forward":
			return m.inbox_upgrade_mode_fast_forward();
		case "workspace":
			return m.inbox_upgrade_mode_workspace();
		case "image":
			return m.inbox_upgrade_mode_image();
	}
}

const FORM_CONTROL_ROLE_SET = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"listbox",
	"option",
	"radio",
	"radiogroup",
	"checkbox",
	"switch",
	"slider",
	"spinbutton",
]);

/**
 * KB-10: single-letter shortcuts are inactive inside text fields and all other form controls
 * (select, combobox, radio, checkbox, switch, slider, number field, listbox).
 */
export function isEditableTarget(target: EventTarget | null): boolean {
	if (typeof target !== "object" || target === null) return false;
	const el = target as {
		readonly tagName?: string;
		readonly isContentEditable?: boolean;
		readonly getAttribute?: (name: string) => string | null;
		readonly closest?: (
			selector: string,
		) => { readonly getAttribute?: (name: string) => string | null } | null;
	};
	const tag = el.tagName?.toUpperCase();
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "OPTION") return true;
	if (el.isContentEditable === true) return true;
	if (typeof el.getAttribute === "function") {
		const ownRole = el.getAttribute("role");
		if (ownRole !== null && FORM_CONTROL_ROLE_SET.has(ownRole)) return true;
	}
	if (typeof el.closest === "function") {
		const roleHost = el.closest("[role]");
		const hostRole = roleHost?.getAttribute?.("role") ?? null;
		if (hostRole !== null && FORM_CONTROL_ROLE_SET.has(hostRole)) return true;
	}
	return false;
}

export function hasOpenOverlay(): boolean {
	if (typeof document === "undefined") return false;
	// ui-drift-allow F-DR-06: querying open overlay roles for KB-10 shortcut guard, not declaring roles
	return document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null;
}
