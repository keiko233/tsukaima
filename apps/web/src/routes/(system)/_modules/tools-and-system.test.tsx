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
	},
}));

mock.module("@/lib/api", () => ({ orpc: {} }));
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
