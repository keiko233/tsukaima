import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolCatalogEntry } from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: {
		settings_system_duration_days_hours: ({ days, hours }: Record<string, string>) =>
			`${days}d ${hours}h`,
		settings_system_duration_hours_minutes: ({ hours, minutes }: Record<string, string>) =>
			`${hours}h ${minutes}m`,
		settings_system_duration_minutes: ({ minutes }: Record<string, string>) => `${minutes}m`,
		settings_system_running_tasks_one: ({ count }: Record<string, string>) =>
			`${count} task is still running and will be interrupted.`,
		settings_system_running_tasks_other: ({ count }: Record<string, string>) =>
			`${count} tasks are still running and will be interrupted.`,
		tools_compression_char_count: ({ count, max }: Record<string, unknown>) => `${count} / ${max}`,
		tools_compression_compress_agent: () => "Compress with agent",
		tools_compression_compressed_description: () => "Compressed description",
		tools_compression_compressed_placeholder: () => "Write concise description",
		tools_compression_deferred: () => "Deferred",
		tools_compression_disabled_hint: () => "Override is disabled.",
		tools_compression_no_parameters: () => "No parameters",
		tools_compression_original_description: () => "Original description",
		tools_compression_original_size: ({ chars, tokens }: Record<string, string>) =>
			`${chars} chars · ${tokens} tokens`,
		tools_compression_override_enabled: () => "Use compressed version",
		tools_compression_parameters: () => "Parameters",
		tools_compression_reset_rewrite: () => "Reset to original",
		tools_compression_save_rewrite: () => "Save rewrite",
		tools_compression_source_builtin: () => "Built-in",
		tools_compression_source_mcp: () => "MCP",
		tools_compression_source_plugin: () => "Plugin",
		tools_compression_stale_hint: () => "Source tool changed.",
		tools_compression_status_compressed: () => "Compressed",
		tools_compression_status_disabled: () => "Disabled",
		tools_compression_status_stale: () => "Stale",
		tools_compression_status_uncompressed: () => "Uncompressed",
		tools_compression_surface_both: () => "Both",
		tools_compression_surface_chat: () => "Chat",
		tools_compression_surface_coding: () => "Coding",
		tools_compression_tokens_saved: ({ count }: Record<string, string>) => `${count} saved`,
		ui_status_bad: () => "Failed",
		ui_status_off: () => "Cancelled",
		ui_status_ok: () => "Done",
		ui_status_on: () => "Connected",
		ui_status_pause: () => "Paused",
		ui_status_queue: () => "Queued",
		ui_status_plan: () => "Scheduled",
		ui_status_run: () => "Running",
		ui_status_unknown: () => "Uncertain",
		ui_status_wait: () => "Needs you",
		settings_tools_panel_empty: () => "Select a tool",
		settings_tools_unsaved_rewrite: () => "Tool rewrite",
		loading: () => "Loading…",
		upgrade_title: () => "Upgrades",
		upgrade_check: () => "Check for updates",
		upgrade_checking: () => "Checking…",
		upgrade_finalize: () => "Finalize upgrade",
		upgrade_open_workspace: () => "Open workspace",
		upgrade_status_diverged: () => "Diverged",
		upgrade_status_unavailable: () => "Unavailable",
		upgrade_status_running: () => "Running",
		upgrade_status_ready: () => "Ready",
		upgrade_status_merging: () => "Merging",
		upgrade_status_restarting: () => "Restarting",
		upgrade_status_completed: () => "Completed",
		upgrade_status_cancelled: () => "Cancelled",
		upgrade_status_failed: () => "Failed",
		upgrade_mode_fast_forward: () => "Fast-forward",
		upgrade_mode_image: () => "Image",
		upgrade_mode_workspace: () => "Workspace",
		upgrade_fast_forward_description: () => "Applies cleanly.",
		upgrade_image_description: () => "Updates container image.",
		upgrade_workspace_description: () => "Runs in workspace.",
		upgrade_dirty_description: () => "Working tree is dirty.",
		settings_system_upgrade_new_version: ({ version }: Record<string, string>) =>
			`Update available: ${version}`,
		settings_system_upgrade_now: () => "Upgrade now",
		settings_system_upgrade_up_to_date: () => "Up to date",
		settings_system_upgrade_up_to_date_hint: ({ version }: Record<string, string>) =>
			`Version ${version}`,
		settings_system_upgrade_running_title: () => "Upgrade in progress",
		settings_system_upgrade_ready_title: () => "Upgrade ready to finish",
		settings_system_commits_count_one: ({ count }: Record<string, string>) => `${count} commit`,
		settings_system_commits_count_other: ({ count }: Record<string, string>) => `${count} commits`,
		settings_system_health_cleanup_unchecked: () => "Not checked yet.",
		settings_system_health_cleanup_clean: () => "Nothing needs clean-up",
		settings_system_health_cleanup_memories_one: ({ count }: Record<string, string>) =>
			`${count} stale memory`,
		settings_system_health_cleanup_memories_other: ({ count }: Record<string, string>) =>
			`${count} stale memories`,
		settings_system_health_cleanup_embeddings_one: ({ count }: Record<string, string>) =>
			`${count} pending embedding`,
		settings_system_health_cleanup_embeddings_other: ({ count }: Record<string, string>) =>
			`${count} pending embeddings`,
		settings_system_health_cleanup_stickers_one: ({ count }: Record<string, string>) =>
			`${count} sticker candidate`,
		settings_system_health_cleanup_stickers_other: ({ count }: Record<string, string>) =>
			`${count} sticker candidates`,
	},
}));

mock.module("@/lib/api", () => ({ client: {}, orpc: {} }));
mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({ connected: true, disconnected: false, lastEventAt: null, retry: () => {} }),
}));

const {
	formatUptime,
	healthLifecycleStatusKey,
	runningTasksWarning,
	upgradeStatusKey,
} = await import("./system-format.ts");
const { ToolDetailInspector, ToolStatusBadge } = await import("./tool-detail-inspector.tsx");
const { UpgradeCardView } = await import("./upgrade-center.tsx");
const { summarizeCleanupHealth } = await import("./system-health-group.tsx");

function makeTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
	return {
		compressedAt: "2026-12-28T00:00:00.000Z",
		compressedBy: "manual",
		compressedChars: 17,
		compressedDescription: "Short description",
		compressedSourceHash: "hash1",
		compressedTokens: 5,
		deferred: false,
		effectiveDescription: "Short description",
		effectiveTokens: 5,
		inScope: true,
		modelName: "demo_tool",
		name: "demo_tool",
		needsCompression: false,
		originalChars: 120,
		originalDescription: "A very long original description of the synthetic demo tool.",
		originalHash: "hash1",
		originalTokens: 32,
		overrideEnabled: true,
		parametersSummary: "{ query: string }",
		savedTokens: 27,
		sourceId: "demo-plugin",
		sourceKind: "plugin",
		sourceLabel: "Demo Plugin",
		status: "compressed",
		surface: "both",
		...overrides,
	};
}

describe("system format helpers (ST-12, P-SE-36)", () => {
	test("formats uptime durations", () => {
		const now = Date.parse("2026-12-28T12:00:00Z");
		expect(formatUptime("2026-12-26T09:00:00Z", now)).toBe("2d 3h");
		expect(formatUptime("2026-12-28T09:45:00Z", now)).toBe("2h 15m");
		expect(formatUptime("2026-12-28T11:52:00Z", now)).toBe("8m");
		expect(formatUptime(undefined, now)).toBeNull();
	});

	test("formats running tasks warning with _one plural", () => {
		expect(runningTasksWarning(0)).toBeNull();
		expect(runningTasksWarning(1)).toBe("1 task is still running and will be interrupted.");
		expect(runningTasksWarning(3)).toBe("3 tasks are still running and will be interrupted.");
	});

	test("maps upgrade and lifecycle states to ST-12 status keys", () => {
		expect(upgradeStatusKey("running")).toBe("run");
		expect(upgradeStatusKey("merging")).toBe("run");
		expect(upgradeStatusKey("restarting")).toBe("run");
		expect(upgradeStatusKey("ready")).toBe("wait");
		expect(upgradeStatusKey("completed")).toBe("ok");
		expect(upgradeStatusKey("cancelled")).toBe("off");
		expect(upgradeStatusKey("failed")).toBe("bad");

		expect(healthLifecycleStatusKey("starting")).toBe("run");
		expect(healthLifecycleStatusKey("ready")).toBe("on");
		expect(healthLifecycleStatusKey("maintenance")).toBe("pause");
		expect(healthLifecycleStatusKey("degraded")).toBe("unknown");
		expect(healthLifecycleStatusKey("failed")).toBe("bad");
	});
});

describe("tool status badge and inspector (P-SE-30)", () => {
	test("renders status badges according to P-SE-30", () => {
		expect(renderToStaticMarkup(<ToolStatusBadge tool={makeTool({ status: "compressed" })} />)).toContain("Compressed");
		expect(renderToStaticMarkup(<ToolStatusBadge tool={makeTool({ status: "stale" })} />)).toContain("Stale");
		expect(renderToStaticMarkup(<ToolStatusBadge tool={makeTool({ status: "disabled" })} />)).toContain("Disabled");
		expect(renderToStaticMarkup(<ToolStatusBadge tool={makeTool({ status: "uncompressed" })} />)).toBe("");
	});

	test("renders tool inspector details and actions", () => {
		const html = renderToStaticMarkup(
			<ToolDetailInspector
				tool={makeTool()}
				savingRewrite={false}
				resettingRewrite={false}
				togglingOverride={false}
				spawning={false}
				onSaveRewrite={async () => true}
				onResetRewrite={() => {}}
				onToggleOverride={() => {}}
				onSpawnCompress={() => {}}
			/>,
		);
		expect(html).toContain("demo_tool");
		expect(html).toContain("A very long original description");
		expect(html).toContain("Short description");
		expect(html).toContain("Save rewrite");
		expect(html).toContain("Reset to original");
		expect(html).toContain("Compress with agent");
	});
});

describe("upgrade card states and cleanup summary (SettingsSystem board)", () => {
	const baseCheck = {
		ahead: 0,
		behind: 6,
		branch: "main",
		canUpgrade: true,
		currentCommit: "aaa111",
		currentVersion: "0.71.0",
		dirty: false,
		mode: "fast_forward" as const,
		remote: "origin",
		status: "available" as const,
		upstreamCommit: "bbb222",
		upstreamRef: "origin/main",
		upstreamVersion: "0.72.0",
	};

	const baseProps = {
		checking: false,
		disconnected: false,
		finalizing: false,
		isError: false,
		latest: null,
		onCheck: () => {},
		onOpenWorkspace: () => {},
		onRequestFinalize: () => {},
		onRequestStart: () => {},
		starting: false,
	};

	test("renders Upgrade now card when update is available", () => {
		const html = renderToStaticMarkup(<UpgradeCardView {...baseProps} check={baseCheck} />);
		expect(html).toContain("Update available: 0.72.0");
		expect(html).toContain("6 commits");
		expect(html).toContain("Upgrade now");
	});

	test("renders calm Up to date state with Check for updates when current", () => {
		const html = renderToStaticMarkup(
			<UpgradeCardView
				{...baseProps}
				check={{ ...baseCheck, behind: 0, canUpgrade: false, status: "up_to_date" }}
			/>,
		);
		expect(html).toContain("Up to date");
		expect(html).toContain("Version 0.71.0");
		expect(html).toContain("Check for updates");
		expect(html).not.toContain("Upgrade now");
	});

	test("renders Finalize upgrade when an upgrade record is ready", () => {
		const html = renderToStaticMarkup(
			<UpgradeCardView
				{...baseProps}
				check={baseCheck}
				latest={{
					ahead: 0,
					autoFinalize: true,
					behind: 6,
					branch: "main",
					completedAt: null,
					createdAt: "2026-12-28T00:00:00.000Z",
					currentCommit: "aaa111",
					currentVersion: "0.71.0",
					error: null,
					id: "upg-1",
					mode: "workspace",
					remote: "origin",
					restartId: null,
					status: "ready",
					targetCommit: "bbb222",
					targetVersion: "0.72.0",
					taskId: null,
					updatedAt: "2026-12-28T00:01:00.000Z",
					upstreamRef: "origin/main",
					workspaceSessionId: "ws-1",
					worktreePath: null,
				}}
			/>,
		);
		expect(html).toContain("Upgrade ready to finish");
		expect(html).toContain("Finalize upgrade");
		expect(html).toContain("Open workspace");
	});

	test("summarizes cleanup health without unknown counters", () => {
		const thresholds = {
			memoryCandidates: 50,
			migrationCurrent: true,
			stickerCandidates: 50,
		};
		expect(summarizeCleanupHealth(null)).toBe("Not checked yet.");
		expect(
			summarizeCleanupHealth({
				checkedAtMs: 1_766_880_000_000,
				healthy: true,
				metrics: {
					embeddingPendingRows: 0,
					memoryCandidateCount: 0,
					migrationCurrent: true,
					migrationVersion: "0001_init",
					stickerCandidateCount: 0,
				},
				reasons: [],
				thresholds,
			}),
		).toBe("Nothing needs clean-up");
		expect(
			summarizeCleanupHealth({
				checkedAtMs: 1_766_880_000_000,
				healthy: false,
				metrics: {
					embeddingPendingRows: 0,
					memoryCandidateCount: 31,
					migrationCurrent: true,
					migrationVersion: "0001_init",
					stickerCandidateCount: 1,
				},
				reasons: ["memory_candidates"],
				thresholds,
			}),
		).toBe("31 stale memories，1 sticker candidate");
	});
});
