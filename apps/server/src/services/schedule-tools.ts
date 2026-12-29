import { type ScheduleRecurrence, scheduleRecurrenceSchema } from "@tsukaima/contracts";
import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record } from "../records.ts";
import {
	ADMIN_CHAT_SCHEDULE_SOURCE,
	type SchedulePrincipal,
	type ScheduledTurn,
	type ScheduleService,
} from "./schedule-service.ts";
import { isValidTimeZone } from "./schedule-time.ts";
import {
	assertAdminCanAccessSession,
	canAccessScheduleRecord,
	parseExternalScheduleTarget,
	resolveScheduleTargetSession,
	scheduleTargetParameter,
	ScheduleToolDeniedError,
	type ExternalScheduleTarget,
	type ResolveExternalScheduleSession,
	type ScheduleAccessMode,
} from "./schedule-tool-target.ts";
import type { SessionMessagingService } from "./session-messaging.ts";

export type { ExternalScheduleTarget, ResolveExternalScheduleSession };

export const SCHEDULE_TOOLS_EXTENSION_NAME = "tsukaima-schedule-tools";
export const SCHEDULE_TOOL_NAMES = [
	"schedule_create",
	"schedule_continue",
	"schedule_list",
	"schedule_get",
	"schedule_update",
	"schedule_cancel",
] as const;

export interface ScheduleToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly logger: Logger;
	readonly messaging: SessionMessagingService;
	readonly resolveExternalSession?: ResolveExternalScheduleSession;
	readonly resolveSessionId: (durableConversationId: string) => Promise<string | undefined>;
	readonly scheduledTurn?: (durableConversationId: string) => Promise<ScheduledTurn | undefined>;
	readonly adminPrincipal?: (
		durableConversationId: string,
		turn?: ScheduledTurn,
	) => Promise<SchedulePrincipal | undefined>;
	readonly schedules: ScheduleService;
}

function text(value: unknown) {
	return {
		output: [
			{
				text: typeof value === "string" ? value : JSON.stringify(value),
				type: "text" as const,
			},
		],
	};
}

function failure(error: unknown) {
	return {
		isError: true as const,
		output: [
			{
				text: JSON.stringify({
					error: error instanceof Error ? error.message : String(error),
				}),
				type: "text" as const,
			},
		],
	};
}

function stringValue(input: Record<string, unknown>, key: string, required = false) {
	const value = input[key];
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (required) throw new Error(`${key} is required`);
	return undefined;
}

function numberValue(input: Record<string, unknown>, key: string) {
	const value = input[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(input: Record<string, unknown>, key: string): boolean | undefined {
	const value = input[key];
	return typeof value === "boolean" ? value : undefined;
}

function defaultTimeZone(): string {
	const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return typeof detected === "string" && isValidTimeZone(detected) ? detected : "UTC";
}

function defaultTitleFromPrompt(prompt: string): string {
	const firstLine = prompt.trim().split("\n")[0]?.trim() ?? "Scheduled reminder";
	return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 77)}...`;
}

/**
 * Normalize explicit `recurrence` or IM convenience shorthands (`at` ISO timestamp or `delayMs`
 * relative delay) into a canonical host `ScheduleRecurrence`.
 */
function resolveRecurrence(input: Record<string, unknown>, nowMs: number): ScheduleRecurrence {
	if (typeof input.recurrence === "object" && input.recurrence !== null) {
		return scheduleRecurrenceSchema.parse(input.recurrence);
	}
	const at = stringValue(input, "at");
	if (at !== undefined) {
		const parsed = Date.parse(at);
		if (!Number.isFinite(parsed)) throw new Error("at must be a valid ISO-8601 timestamp");
		return { at: new Date(parsed).toISOString(), kind: "once" };
	}
	const delayMs = numberValue(input, "delayMs");
	if (delayMs !== undefined) {
		if (delayMs < 0) throw new Error("delayMs must be non-negative");
		return { at: new Date(nowMs + Math.floor(delayMs)).toISOString(), kind: "once" };
	}
	throw new Error("recurrence, at, or delayMs is required");
}

function tool(input: {
	readonly deferred?: boolean;
	readonly description: string;
	readonly execute: DurableToolRegistration["execute"];
	readonly name: string;
	readonly parameters: Record<string, unknown>;
	readonly surface: "chat" | "coding" | "both";
}): DurableToolRegistration {
	return {
		...(input.deferred === false ? {} : { deferred: true }),
		description: input.description,
		execute: input.execute,
		name: input.name,
		parameters: input.parameters,
		surface: input.surface,
	};
}

const recurrenceParameter = {
	description: "once, interval, or calendar recurrence; all timestamps are ISO-8601.",
	properties: {
		anchorAt: { type: "string" },
		at: { type: "string" },
		daysOfWeek: { items: { maximum: 6, minimum: 0, type: "integer" }, type: "array" },
		everyMs: { minimum: 60_000, type: "integer" },
		kind: { enum: ["once", "interval", "calendar"], type: "string" },
		startDate: { type: "string" },
		time: { type: "string" },
		until: { type: "string" },
	},
	required: ["kind"],
	type: "object",
};

/**
 * Model-visible schedule tools. By default they operate on the invocation's session; verified
 * administrators may target other accessible sessions via `targetSessionId` or `target`.
 */
export function createScheduleToolsExtension(options: ScheduleToolsOptions): DurableExtension {
	const resolveCurrentSession = async (durableConversationId: string): Promise<string> => {
		const sessionId = await options.resolveSessionId(durableConversationId);
		if (sessionId === undefined) throw new Error("Current session is not mapped to a session");
		return sessionId;
	};
	const audit = async (entry: AuditEntry): Promise<void> => {
		try {
			await options.audit?.(entry);
		} catch (error) {
			options.logger.warn("schedule tool audit failed", {
				error: error instanceof Error ? error.message : String(error),
				tool: entry.action,
			});
		}
	};
	const run = async <T>(name: string, conversationId: string, body: () => Promise<T>) => {
		try {
			const result = await body();
			await audit({
				action: `schedule-tool.${name}`,
				actorKind: "agent",
				payload: { conversationId },
				result: "ok",
				targetKind: "schedule-tool",
			});
			return text(result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await audit({
				action: `schedule-tool.${name}`,
				actorKind: "agent",
				payload: { conversationId },
				reason: message,
				result: error instanceof ScheduleToolDeniedError ? "denied" : "failed",
				targetKind: "schedule-tool",
			});
			return failure(error);
		}
	};
	const ownedSchedule = async (
		sessionId: string,
		scheduleId: string,
		conversationId: string,
		mode: ScheduleAccessMode,
	) => {
		const detail = await options.schedules.get(scheduleId);
		if (detail === null) throw new Error("Schedule not found");
		const principal = await options.adminPrincipal?.(conversationId);
		if (detail.targetSessionId !== sessionId) {
			if (principal === undefined) {
				throw new ScheduleToolDeniedError(
					"admin_required: cross-session schedule access requires a verified administrator",
				);
			}
			const [currentSession, targetSession] = await Promise.all([
				options.messaging.session(sessionId),
				options.messaging.session(detail.targetSessionId),
			]);
			assertAdminCanAccessSession(principal, currentSession, targetSession);
		}
		if (!canAccessScheduleRecord({ detail, mode, principal })) {
			throw new ScheduleToolDeniedError(
				"Agent tools may only manage agent schedules or their administrator's schedules",
			);
		}
		return detail;
	};

	const create = tool({
		deferred: false,
		description:
			"Create a durable reminder, recurring check-in, or delayed agent turn in the current session, or (for verified administrators) in another chat session via `target` or `targetSessionId`. Supports absolute ISO-8601 timestamps (`at` or `recurrence`), IANA `timeZone`, recurrence (`once`, `interval`, `calendar`), `cancelIfReplied`, `flexWindowMs`, and quiet-hours deferral for one-off reminders.",
		name: "schedule_create",
		parameters: {
			properties: {
				actionKind: { enum: ["agent_turn", "notify"], type: "string" },
				at: {
					description:
						"Shorthand ISO-8601 timestamp with offset for a one-off reminder (alternative to recurrence).",
					type: "string",
				},
				cancelIfReplied: {
					description:
						"If true, automatically cancel this reminder/check-in if the user replies before it fires.",
					type: "boolean",
				},
				dedupeKey: { type: "string" },
				delayMs: {
					description:
						"Shorthand relative delay in milliseconds for a one-off reminder (alternative to recurrence/at).",
					minimum: 0,
					type: "integer",
				},
				dueWindowMs: {
					description: "Alias for flexWindowMs: skip if firing falls past this window in ms.",
					minimum: 1,
					type: "integer",
				},
				flexWindowMs: {
					description: "Optional flex window in ms after the scheduled time before expiring.",
					minimum: 1,
					type: "integer",
				},
				maxRuns: { minimum: 1, type: "integer" },
				prompt: { type: "string" },
				recurrence: recurrenceParameter,
				respectQuietHours: {
					description:
						"Whether to honor conversation quiet hours. Defaults to true for IM conversations; one-off reminders defer to quiet-hours end.",
					type: "boolean",
				},
				sessionId: {
					description: "Alias for targetSessionId.",
					type: "string",
				},
				target: scheduleTargetParameter,
				targetSessionId: {
					description:
						"Optional target session id. Defaults to the current session; targeting another session requires a verified administrator.",
					type: "string",
				},
				timeZone: {
					description: "IANA time zone (e.g. Asia/Shanghai, UTC). Defaults to the host time zone.",
					type: "string",
				},
				title: { type: "string" },
			},
			required: ["prompt"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_create", conversationId, async () => {
				if (await options.scheduledTurn?.(conversationId)) {
					throw new Error("Use schedule_continue to arrange the next check from a scheduled turn");
				}
				const currentSessionId = await resolveCurrentSession(conversationId);
				const currentSession = await options.messaging.session(currentSessionId);
				// Validate schedule fields before creating any missing external chat/session row.
				const prompt = stringValue(input, "prompt", true)!;
				const title = stringValue(input, "title") ?? defaultTitleFromPrompt(prompt);
				const timeZone = stringValue(input, "timeZone") ?? defaultTimeZone();
				if (!isValidTimeZone(timeZone)) throw new Error(`Invalid time zone: ${timeZone}`);
				const recurrence = resolveRecurrence(input, Date.now());
				const cancelIfReplied = booleanValue(input, "cancelIfReplied");
				const flexWindowMs =
					numberValue(input, "flexWindowMs") ?? numberValue(input, "dueWindowMs");
				const resolvedTarget = await resolveScheduleTargetSession({
					adminPrincipal: options.adminPrincipal,
					conversationId,
					createIfMissing: true,
					currentSession,
					currentSessionId,
					messaging: options.messaging,
					resolveExternalSession: options.resolveExternalSession,
					target: parseExternalScheduleTarget(input.target),
					targetSessionId: stringValue(input, "targetSessionId") ?? stringValue(input, "sessionId"),
				});
				const targetSession = resolvedTarget.session;
				if (targetSession === undefined || resolvedTarget.sessionId === undefined) {
					throw new Error("Target session not found");
				}
				const isTargetImChat =
					targetSession.chat.kind === "private" || targetSession.chat.kind === "group";
				const respectQuietHours = booleanValue(input, "respectQuietHours") ?? isTargetImChat;
				const actionKind = input.actionKind === "notify" ? "notify" : "agent_turn";
				const resolvedActionKind =
					targetSession.session.kind === "workspace" && actionKind !== "notify"
						? ("workspace_turn" as const)
						: actionKind;
				const principal =
					resolvedTarget.principal ?? (await options.adminPrincipal?.(conversationId));
				const isAdminIm = principal?.kind === "im" && isTargetImChat;
				const isAdminWebui = principal?.kind === "webui";
				if (
					resolvedActionKind === "workspace_turn" &&
					currentSession.session.kind !== "workspace" &&
					!isAdminWebui
				) {
					throw new ScheduleToolDeniedError(
						"workspace_turn requires a workspace session or WebUI administrator",
					);
				}
				const ownerKind = isAdminIm || isAdminWebui ? "user" : "agent";
				const ownerId = isAdminIm ? principal.id : isAdminWebui ? "webui-admin" : "agent";
				const ownerIsAdmin = isAdminIm || isAdminWebui ? true : undefined;
				const source = isAdminIm
					? ADMIN_CHAT_SCHEDULE_SOURCE
					: isAdminWebui
						? "webui"
						: currentSession.session.kind === "workspace"
							? "workspace-tool"
							: "chat-tool";
				const detail = await options.schedules.create({
					actionKind: resolvedActionKind,
					...(cancelIfReplied === undefined ? {} : { cancelIfReplied }),
					...(stringValue(input, "dedupeKey") === undefined
						? {}
						: { dedupeKey: stringValue(input, "dedupeKey")! }),
					...(flexWindowMs === undefined ? {} : { flexWindowMs: Math.floor(flexWindowMs) }),
					...(numberValue(input, "maxRuns") === undefined
						? {}
						: { maxRuns: numberValue(input, "maxRuns")! }),
					ownerId,
					...(ownerIsAdmin === undefined ? {} : { ownerIsAdmin }),
					ownerKind,
					prompt,
					recurrence,
					respectQuietHours,
					source,
					targetSessionId: resolvedTarget.sessionId,
					timeZone,
					title,
				});
				return {
					cancelIfReplied: detail.cancelIfReplied,
					flexWindowMs: detail.flexWindowMs,
					nextRunAt: detail.nextRunAt,
					respectQuietHours: detail.respectQuietHours,
					scheduleId: detail.id,
					status: detail.status,
					targetSessionId: detail.targetSessionId,
					targetSessionTitle: detail.targetSessionTitle,
					timeZone: detail.timeZone,
				};
			});
		},
	});

	const continuation = tool({
		deferred: false,
		description:
			"During a scheduled agent turn, arrange one durable follow-up in this session if another check is needed. Supply a future delay and a self-contained prompt for that run. Finish without calling this tool when no further check is needed.",
		name: "schedule_continue",
		parameters: {
			properties: {
				delayMs: { minimum: 1, type: "integer" },
				prompt: { type: "string" },
			},
			required: ["delayMs", "prompt"],
			type: "object",
		},
		surface: "chat",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_continue", conversationId, async () => {
				const turn = await options.scheduledTurn?.(conversationId);
				if (turn === undefined) throw new Error("This tool requires an active scheduled turn");
				const delayMs = numberValue(input, "delayMs");
				if (delayMs === undefined || !Number.isSafeInteger(delayMs) || delayMs < 1) {
					throw new Error("delayMs must be a positive whole number");
				}
				const sessionId = await resolveCurrentSession(conversationId);
				const principal = await options.adminPrincipal?.(conversationId, turn);
				const detail = await options.schedules.continueTurn({
					atMs: api.now() + delayMs,
					...(principal === undefined ? {} : { principal }),
					prompt: stringValue(input, "prompt", true)!,
					sessionId,
					turn,
				});
				return { nextRunAt: detail.nextRunAt, scheduleId: detail.id, status: detail.status };
			});
		},
	});

	const list = tool({
		deferred: false,
		description:
			"List durable schedules for the current session, or (for verified administrators) for another chat session via `target`/`targetSessionId` or across accessible sessions with `all: true`.",
		name: "schedule_list",
		parameters: {
			properties: {
				all: {
					description: "If true, list schedules across accessible sessions (admin only).",
					type: "boolean",
				},
				sessionId: {
					description: "Alias for targetSessionId.",
					type: "string",
				},
				status: { enum: ["active", "paused", "completed", "cancelled", "failed"], type: "string" },
				target: scheduleTargetParameter,
				targetSessionId: {
					description:
						"Optional target session id. Defaults to the current session; targeting another session requires a verified administrator.",
					type: "string",
				},
			},
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_list", conversationId, async () => {
				const currentSessionId = await resolveCurrentSession(conversationId);
				const status =
					input.status === "active" ||
					input.status === "paused" ||
					input.status === "completed" ||
					input.status === "cancelled" ||
					input.status === "failed"
						? input.status
						: undefined;
				const all = booleanValue(input, "all") === true;
				const targetSessionId =
					stringValue(input, "targetSessionId") ?? stringValue(input, "sessionId");
				const target = parseExternalScheduleTarget(input.target);
				if (all) {
					if (targetSessionId !== undefined || target !== undefined) {
						throw new Error("Provide either all or target/targetSessionId, not both");
					}
					const principal = await options.adminPrincipal?.(conversationId);
					if (principal === undefined) {
						throw new ScheduleToolDeniedError(
							"admin_required: cross-session schedule listing requires a verified administrator",
						);
					}
					const rows = await options.schedules.list({
						limit: principal.kind === "webui" ? 50 : 200,
						...(status === undefined ? {} : { status }),
					});
					const visibleRows =
						principal.kind === "webui"
							? rows
							: await (async () => {
									const currentSession = await options.messaging.session(currentSessionId);
									const accessCache = new Map<string, boolean>();
									const filtered = [];
									for (const row of rows) {
										let allowed = accessCache.get(row.targetSessionId);
										if (allowed === undefined) {
											try {
												const candidateSession = await options.messaging.session(
													row.targetSessionId,
												);
												assertAdminCanAccessSession(principal, currentSession, candidateSession);
												allowed = true;
											} catch {
												allowed = false;
											}
											accessCache.set(row.targetSessionId, allowed);
										}
										if (allowed) filtered.push(row);
										if (filtered.length >= 50) break;
									}
									return filtered;
								})();
					return {
						schedules: visibleRows.map((row) => ({
							actionKind: row.actionKind,
							id: row.id,
							nextRunAt: row.nextRunAt,
							ownerKind: row.ownerKind,
							source: row.source,
							status: row.status,
							targetSessionId: row.targetSessionId,
							targetSessionTitle: row.targetSessionTitle,
							title: row.title,
						})),
					};
				}
				const currentSession = await options.messaging.session(currentSessionId);
				const resolvedTarget = await resolveScheduleTargetSession({
					adminPrincipal: options.adminPrincipal,
					conversationId,
					createIfMissing: false,
					currentSession,
					currentSessionId,
					messaging: options.messaging,
					resolveExternalSession: options.resolveExternalSession,
					target,
					targetSessionId,
				});
				if (resolvedTarget.sessionId === undefined) return { schedules: [] };
				const rows = await options.schedules.list({
					limit: 50,
					sessionId: resolvedTarget.sessionId,
					...(status === undefined ? {} : { status }),
				});
				return {
					schedules: rows.map((row) => ({
						actionKind: row.actionKind,
						id: row.id,
						nextRunAt: row.nextRunAt,
						ownerKind: row.ownerKind,
						source: row.source,
						status: row.status,
						targetSessionId: row.targetSessionId,
						targetSessionTitle: row.targetSessionTitle,
						title: row.title,
					})),
				};
			});
		},
	});

	const get = tool({
		description:
			"Read one durable schedule and its recent occurrence history. Verified administrators may read schedules in other accessible sessions.",
		name: "schedule_get",
		parameters: {
			properties: { scheduleId: { type: "string" } },
			required: ["scheduleId"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_get", conversationId, async () => {
				const sessionId = await resolveCurrentSession(conversationId);
				const detail = await ownedSchedule(
					sessionId,
					stringValue(input, "scheduleId", true)!,
					conversationId,
					"read",
				);
				return {
					occurrences: detail.occurrences.slice(0, 10),
					schedule: detail,
				};
			});
		},
	});

	const update = tool({
		description:
			"Update an agent-created schedule (or your own administrator schedule). Verified administrators may target schedules in other accessible sessions.",
		name: "schedule_update",
		parameters: {
			properties: {
				cancelIfReplied: { type: "boolean" },
				flexWindowMs: { minimum: 1, type: "integer" },
				prompt: { type: "string" },
				recurrence: recurrenceParameter,
				respectQuietHours: { type: "boolean" },
				scheduleId: { type: "string" },
				timeZone: { type: "string" },
				title: { type: "string" },
			},
			required: ["scheduleId"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_update", conversationId, async () => {
				const sessionId = await resolveCurrentSession(conversationId);
				const scheduleId = stringValue(input, "scheduleId", true)!;
				await ownedSchedule(sessionId, scheduleId, conversationId, "update");
				const cancelIfReplied = booleanValue(input, "cancelIfReplied");
				const flexWindowMs = numberValue(input, "flexWindowMs");
				const respectQuietHours = booleanValue(input, "respectQuietHours");
				const detail = await options.schedules.update({
					scheduleId,
					...(cancelIfReplied === undefined ? {} : { cancelIfReplied }),
					...(flexWindowMs === undefined ? {} : { flexWindowMs: Math.floor(flexWindowMs) }),
					...(stringValue(input, "prompt") === undefined
						? {}
						: { prompt: stringValue(input, "prompt")! }),
					...(input.recurrence === undefined
						? {}
						: { recurrence: scheduleRecurrenceSchema.parse(input.recurrence) }),
					...(respectQuietHours === undefined ? {} : { respectQuietHours }),
					...(stringValue(input, "timeZone") === undefined
						? {}
						: { timeZone: stringValue(input, "timeZone")! }),
					...(stringValue(input, "title") === undefined
						? {}
						: { title: stringValue(input, "title")! }),
				});
				return { nextRunAt: detail.nextRunAt, scheduleId: detail.id, status: detail.status };
			});
		},
	});

	const cancel = tool({
		deferred: false,
		description:
			"Cancel an agent-created schedule (or, for verified administrators, your own schedule or a WebUI-created schedule in an accessible session). Verified administrators may cancel schedules in other accessible sessions.",
		name: "schedule_cancel",
		parameters: {
			properties: { scheduleId: { type: "string" } },
			required: ["scheduleId"],
			type: "object",
		},
		surface: "both",
		async execute(args, api) {
			const input = record(args);
			const conversationId = String(api.conversationId);
			return run("schedule_cancel", conversationId, async () => {
				const sessionId = await resolveCurrentSession(conversationId);
				const scheduleId = stringValue(input, "scheduleId", true)!;
				await ownedSchedule(sessionId, scheduleId, conversationId, "cancel");
				const summary = await options.schedules.cancel(scheduleId);
				return { scheduleId: summary.id, status: summary.status };
			});
		},
	});

	return {
		name: SCHEDULE_TOOLS_EXTENSION_NAME,
		tools: [create, continuation, list, get, update, cancel],
	};
}
