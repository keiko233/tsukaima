import { describe, expect, mock, test } from "bun:test";
import { filterPaletteItems } from "@tsukaima/ui";

mock.module("@/lib/api", () => ({ client: {}, orpc: {} }));
mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useToast: () => ({ error: () => {}, show: () => {}, success: () => {} }),
}));
mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({
		connected: true,
		disconnected: false,
		lastEventAt: null,
		retry: () => {},
	}),
}));
const baseMessages: Record<string, (...args: never[]) => string> = {
		shell_palette_group_failed: () => "Could not load this group",
		shell_palette_retry: () => "Retry",
		shell_palette_contact_person: () => "Person",
		shell_palette_contact_group: ({ count }: { count: number }) => `Group, ${count} members`,
		shell_palette_schedule_detail: ({ next, target }: { next: string; target: string }) =>
			`${next} · ${target}`,
		shell_palette_goal_detail: ({ status, time }: { status: string; time: string }) =>
			`${status} · ${time}`,
		shell_palette_action_open: () => "Open",
		shell_palette_action_pause: () => "Pause",
		shell_palette_action_resume: () => "Resume",
		shell_palette_action_run_now: () => "Run now",
		shell_settings_models: () => "Models",
		shell_settings_sessions: () => "Session defaults",
		shell_settings_personas: () => "Personas and prompts",
		shell_settings_tools: () => "Tools and compression",
		shell_settings_system: () => "Updates and maintenance",
		shell_settings_browser: () => "Appearance and language",
		shell_settings_group_tsukaima: () => "Tsukaima",
		shell_settings_group_system: () => "System",
		shell_settings_group_browser: () => "This browser",
		shell_settings_logs: () => "Logs",
		settings_models_group_decision: () => "Decision & background",
		settings_models_group_device: () => "Device control",
		settings_models_group_vector: () => "Vector & multimodal",
		settings_models_group_providers: () => "Providers",
		settings_models_group_usage: () => "Usage",
		settings_models_group_talking: () => "Talking and working",
		settings_models_group_background: () => "Background decisions",
		settings_models_group_media: () => "Images, voice and more",
		settings_models_plugins_title: () => "Plugin models",
		settings_models_plugins_section: () => "From plugins",
		settings_models_role_chat: () => "Chat",
		settings_models_role_workspace: () => "Workspace",
		settings_models_role_decision_fast: () => "Device Fast-Path vision model",
		settings_models_role_embedding: () => "Embedding model",
		settings_models_role_media_understand: () => "Media understanding",
		settings_chat_effort_label: () => "Chat reasoning effort",
		settings_gate_model_label: () => "Conversation gate model",
		settings_sidechat_model_label: () => "Sidechat model",
		settings_memory_model_label: () => "Memory consolidation model",
		settings_hygiene_model_label: () => "Data hygiene model",
		settings_log_level_label: () => "Log level",
		settings_theme_label: () => "Theme",
		settings_language_label: () => "Language",
		settings_browser_run_detail: () => "Run detail",
		settings_browser_account: () => "Account",
		settings_group_session: () => "Conversations",
		settings_appearance_label: () => "Appearance",
		hygiene_title: () => "Data hygiene",
		hygiene_settings_title: () => "Hygiene schedule",
		hygiene_runs_title: () => "Hygiene runs",
		github_title: () => "GitHub",
		github_runs: () => "GitHub runs",
		github_pulls: () => "Pull requests",
		ui_status_run: () => "Running",
		ui_status_wait: () => "Needs you",
		ui_status_ok: () => "Done",
		ui_status_bad: () => "Failed",
		ui_status_pause: () => "Paused",
		ui_status_queue: () => "Queued",
		ui_status_plan: () => "Scheduled",
		ui_status_off: () => "Cancelled",
		ui_status_unknown: () => "Uncertain",
		ui_status_on: () => "Connected",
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
		library_media_kind_image: () => "Image",
		library_media_kind_video: () => "Video",
		library_media_kind_audio: () => "Audio",
		library_media_kind_sticker: () => "Sticker",
		library_media_kind_file: () => "File",
		library_media_action_favorite: () => "Favorite",
		library_media_action_unfavorite: () => "Remove favorite",
		settings_ai_providers_api_key: () => "API key",
		policy_quiet_hours: () => "Quiet hours",
	};

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(baseMessages, {
		get: (target, key: string) => target[key] ?? (() => key),
	}),
}));

const { buildContactsPaletteItems } = await import("./contacts");
const { buildTasksPaletteItems } = await import("./tasks");
const { buildSettingsPaletteItems } = await import("./settings");
const { buildLibraryPaletteItems } = await import("./library");

describe("contacts palette provider", () => {
	const users = [{ id: "u1", displayName: "Alex Mercer", preferredName: "Al" }];
	const groups = [{ id: "g1", title: "Alex fan club", memberCount: 4 }];

	test("keeps displayName matches visible via matched: true", () => {
		const items = buildContactsPaletteItems({
			searchText: "mercer",
			users,
			groups,
			usersError: false,
			groupsError: false,
			onOpenUser: () => {},
			onOpenGroup: () => {},
			onRetryUsers: () => {},
			onRetryGroups: () => {},
		});
		expect(items.map((item) => item.id)).toEqual(["contact:user:u1"]);
		expect(items[0]?.title).toBe("Al");
		expect(items[0]?.matched).toBe(true);
		expect(filterPaletteItems(items, "mercer", "all").map((item) => item.id)).toEqual([
			"contact:user:u1",
		]);
	});

	test("shows error row next to loaded rows when only one query fails and retries failed query only", () => {
		let userRetries = 0;
		let groupRetries = 0;
		const items = buildContactsPaletteItems({
			searchText: "alex",
			users,
			groups,
			usersError: true,
			groupsError: false,
			onOpenUser: () => {},
			onOpenGroup: () => {},
			onRetryUsers: () => {
				userRetries += 1;
			},
			onRetryGroups: () => {
				groupRetries += 1;
			},
		});
		expect(items.map((item) => item.id)).toEqual(["contact:group:g1", "contacts:error"]);
		const errorRow = items.find((item) => item.id === "contacts:error")!;
		expect(errorRow.matched).toBe(true);
		expect(errorRow.keepOpen).toBe(true);
		errorRow.run();
		expect(userRetries).toBe(1);
		expect(groupRetries).toBe(0);
	});

	test("shows error row even when loaded rows hit MAX_CONTACTS", () => {
		const manyUsers = Array.from({ length: 6 }, (_, i) => ({
			id: `u${i}`,
			displayName: `Match ${i}`,
			preferredName: null,
		}));
		const items = buildContactsPaletteItems({
			searchText: "match",
			users: manyUsers,
			groups: [],
			usersError: false,
			groupsError: true,
			onOpenUser: () => {},
			onOpenGroup: () => {},
			onRetryUsers: () => {},
			onRetryGroups: () => {},
		});
		expect(items).toHaveLength(6);
		expect(items.at(-1)?.id).toBe("contacts:error");
	});
});

describe("tasks palette provider", () => {
	const schedules = [
		{
			id: "s1",
			title: "Morning brief",
			status: "paused" as const,
			nextRunAt: null,
			targetSessionId: "sess-1",
			targetSessionTitle: "Camp chat",
		},
	];
	const goals = [
		{
			id: "g1",
			title: "Pack gear",
			status: "completed" as const,
			updatedAt: "2026-12-28T00:00:00.000Z",
		},
	];

	test("uses localized ST- status words for schedules without nextRunAt and goals", () => {
		const items = buildTasksPaletteItems({
			searchText: "",
			schedules,
			goals,
			schedulesError: false,
			goalsError: false,
			disconnected: false,
			onOpenSchedule: () => {},
			onToggleSchedule: () => {},
			onRunSchedule: () => {},
			onOpenGoal: () => {},
			onToggleGoal: () => {},
			onRetrySchedules: () => {},
			onRetryGoals: () => {},
		});
		expect(items[0]?.detail).toContain("Paused");
		expect(items[0]?.detail).not.toContain("paused");
		expect(items[1]?.detail).toContain("Done");
		expect(items[1]?.detail).not.toContain("completed");
	});

	test("shows error row alongside loaded goals when schedules fail and retries schedules only", () => {
		let schedRetries = 0;
		let goalRetries = 0;
		const items = buildTasksPaletteItems({
			searchText: "",
			schedules,
			goals,
			schedulesError: true,
			goalsError: false,
			disconnected: false,
			onOpenSchedule: () => {},
			onToggleSchedule: () => {},
			onRunSchedule: () => {},
			onOpenGoal: () => {},
			onToggleGoal: () => {},
			onRetrySchedules: () => {
				schedRetries += 1;
			},
			onRetryGoals: () => {
				goalRetries += 1;
			},
		});
		expect(items.map((item) => item.id)).toEqual(["goal:g1", "tasks:error"]);
		const errorRow = items.find((item) => item.id === "tasks:error")!;
		errorRow.run();
		expect(schedRetries).toBe(1);
		expect(goalRetries).toBe(0);
	});

	test("disables server-calling actions while disconnected", () => {
		const items = buildTasksPaletteItems({
			searchText: "",
			schedules,
			goals: [
				{
					id: "g2",
					title: "Active goal",
					status: "running",
					updatedAt: "2026-12-28T00:00:00.000Z",
				},
			],
			schedulesError: false,
			goalsError: false,
			disconnected: true,
			onOpenSchedule: () => {},
			onToggleSchedule: () => {},
			onRunSchedule: () => {},
			onOpenGoal: () => {},
			onToggleGoal: () => {},
			onRetrySchedules: () => {},
			onRetryGoals: () => {},
		});
		const schedActions = items[0]?.actions ?? [];
		expect(schedActions.find((a) => a.id === "schedule:s1:open")?.disabled).toBeUndefined();
		expect(schedActions.find((a) => a.id === "schedule:s1:toggle")?.disabled).toBe(true);
		expect(schedActions.find((a) => a.id === "schedule:s1:run")?.disabled).toBe(true);

		const goalActions = items[1]?.actions ?? [];
		expect(goalActions.find((a) => a.id === "goal:g2:open")?.disabled).toBeUndefined();
		expect(goalActions.find((a) => a.id === "goal:g2:toggle")?.disabled).toBe(true);
	});
});

describe("settings palette provider", () => {
	test("indexes settings group titles and keeps matched items visible", () => {
		const byProviders = buildSettingsPaletteItems("providers", () => {});
		expect(byProviders.map((item) => item.id)).toEqual(["settings:models"]);
		expect(byProviders[0]?.matched).toBe(true);
		expect(filterPaletteItems(byProviders, "providers", "all").map((item) => item.id)).toEqual([
			"settings:models",
		]);

		const byHygiene = buildSettingsPaletteItems("hygiene", () => {});
		expect(byHygiene.map((item) => item.id)).toEqual(["settings:system"]);

		const byConversations = buildSettingsPaletteItems("conversations", () => {});
		expect(byConversations.map((item) => item.id)).toEqual(["settings:sessions"]);
	});
});

describe("library palette provider", () => {
	test("builds matched media items with favorite action and retry row on error", () => {
		const items = buildLibraryPaletteItems({
			items: [
				{
					createdAt: "2026-12-28T00:00:00.000Z",
					durationMs: null,
					expiresAt: null,
					favorite: false,
					height: 100,
					id: "media-1",
					kind: "image",
					latestOrigin: {
						conversationId: null,
						createdAt: "2026-12-28T00:00:00.000Z",
						id: "orig-1",
						mediaId: "media-1",
						messageId: null,
						model: null,
						origin: "generated",
						parameters: null,
						prompt: "Sunset camp sketch",
						provider: null,
						runId: null,
					},
					mimeType: "image/png",
					originCount: 1,
					origins: ["generated"],
					sha256: "abc",
					sizeBytes: 1234,
					source: "generated",
					width: 100,
				},
			],
			isError: false,
			disconnected: false,
			onOpen: () => {},
			onToggleFavorite: () => {},
			onRetry: () => {},
		});
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe("library:media:media-1");
		expect(items[0]?.matched).toBe(true);
		expect(items[0]?.actions?.map((a) => a.label)).toEqual(["Open", "Favorite"]);

		const errItems = buildLibraryPaletteItems({
			items: [],
			isError: true,
			disconnected: false,
			onOpen: () => {},
			onToggleFavorite: () => {},
			onRetry: () => {},
		});
		expect(errItems[0]?.keepOpen).toBe(true);
		expect(errItems[0]?.matched).toBe(true);
	});
});
