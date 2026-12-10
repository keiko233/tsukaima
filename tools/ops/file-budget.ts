#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export type FileArchetype =
	| "composition-root"
	| "contract-or-schema"
	| "domain-module"
	| "rpc-handler"
	| "test"
	| "ui-component";

export interface BudgetRule {
	readonly archetype: FileArchetype;
	readonly warnLines: number;
	readonly maxLines: number;
	readonly match: (path: string) => boolean;
}

export type BudgetViolationReason =
	| "exceeds-budget"
	| "exceeds-legacy-ceiling"
	| "missing-legacy-file"
	| "stale-legacy-ceiling";

export interface BudgetViolation {
	readonly path: string;
	readonly archetype: FileArchetype;
	readonly lines: number;
	readonly limit: number;
	readonly reason: BudgetViolationReason;
}

export interface BudgetWarning {
	readonly path: string;
	readonly archetype: FileArchetype;
	readonly lines: number;
	readonly warnLines: number;
	readonly maxLines: number;
}

export interface BudgetScanOptions {
	readonly root?: string;
	/** Explicit repository-relative POSIX paths; when absent, `git ls-files` supplies tracked TS/TSX files. */
	readonly files?: readonly string[];
	readonly legacyCeilings?: Readonly<Record<string, number>>;
}

export interface BudgetScanResult {
	readonly filesScanned: number;
	readonly violations: readonly BudgetViolation[];
	readonly warnings: readonly BudgetWarning[];
}

export const BUDGET_RULES: readonly BudgetRule[] = [
	{
		archetype: "test",
		warnLines: 600,
		maxLines: 900,
		match: (path) =>
			path.endsWith(".test.ts") ||
			path.endsWith(".test.tsx") ||
			path.endsWith(".spec.ts") ||
			path.endsWith(".spec.tsx") ||
			path.includes("/tests/") ||
			path.startsWith("e2e/"),
	},
	{
		archetype: "composition-root",
		warnLines: 250,
		maxLines: 400,
		match: (path) =>
			path === "apps/server/src/lifecycle.ts" ||
			path === "apps/server/src/app.ts" ||
			path === "apps/server/src/main.ts",
	},
	{
		archetype: "rpc-handler",
		warnLines: 250,
		maxLines: 400,
		match: (path) => path.startsWith("apps/server/src/rpc/") || path.endsWith("/rpc.ts"),
	},
	{
		archetype: "ui-component",
		warnLines: 300,
		maxLines: 450,
		match: (path) => path.endsWith(".tsx"),
	},
	{
		archetype: "contract-or-schema",
		warnLines: 350,
		maxLines: 550,
		match: (path) =>
			path.startsWith("packages/contracts/src/") || path.startsWith("packages/db/src/"),
	},
	{
		archetype: "domain-module",
		warnLines: 500,
		maxLines: 700,
		match: () => true,
	},
];

/**
 * Monotonic ratchet ceilings for pre-existing files that exceed their archetype hard limit.
 * Legacy files may never grow past their pinned ceiling; once a file is split to or below its
 * archetype `maxLines`, its entry must be removed from this map.
 */
export const LEGACY_LINE_CEILINGS: Readonly<Record<string, number>> = {
	"apps/server/src/app.ts": 451,
	"apps/server/src/lifecycle.ts": 4196,
	"apps/server/src/rpc/admin.ts": 1118,
	"apps/server/src/services/admin-settings-tools.ts": 812,
	"apps/server/src/services/ai-provider-discovery.ts": 793,
	"apps/server/src/services/ai-provider-registry.ts": 1768,
	"apps/server/src/services/chat-history-service.ts": 743,
	"apps/server/src/services/context-provider.ts": 1953,
	"apps/server/src/services/conversation-policy.ts": 1047,
	"apps/server/src/services/conversation-router.ts": 1811,
	"apps/server/src/services/conversation-runs.ts": 1170,
	"apps/server/src/services/data-hygiene.ts": 734,
	"apps/server/src/services/memory-consolidation.ts": 720,
	"apps/server/src/services/memory-service.ts": 4241,
	"apps/server/src/services/plugin-host.ts": 1537,
	"apps/server/src/services/reply-dispatcher.ts": 2732,
	"apps/server/src/services/schedule-service.ts": 1462,
	"apps/server/src/services/social-profile.ts": 872,
	"apps/server/src/services/tool-compression.ts": 1011,
	"apps/server/src/services/upgrade-service.ts": 1139,
	"apps/server/src/services/webui.ts": 1670,
	"apps/server/src/services/workspace-native-runner.ts": 2572,
	"apps/server/src/services/workspace-tools.ts": 756,
	"apps/server/src/services/workspace.ts": 1396,
	"apps/server/tests/admin-settings-tools.test.ts": 972,
	"apps/server/tests/batch-2-acceptance.test.ts": 1047,
	"apps/server/tests/batch-4-acceptance.test.ts": 1822,
	"apps/server/tests/batch-4-scheduling.test.ts": 1361,
	"apps/server/tests/chat-self-tune-tools.test.ts": 1144,
	"apps/server/tests/context-provider.test.ts": 2228,
	"apps/server/tests/data-hygiene.test.ts": 938,
	"apps/server/tests/memory-service.test.ts": 1025,
	"apps/server/tests/reply-recovery.test.ts": 978,
	"apps/server/tests/sticker-meme.test.ts": 944,
	"apps/server/tests/workspace-native-runner.test.ts": 1778,
	"apps/web/src/routes/(messaging)/_modules/chat-page.tsx": 663,
	"apps/web/src/routes/(messaging)/_modules/context-panel-view.tsx": 612,
	"apps/web/src/routes/(messaging)/_modules/run-step-items.tsx": 541,
	"apps/web/src/routes/(messaging)/_modules/session-inspector-sidebar.tsx": 612,
	"apps/web/src/routes/(messaging)/_modules/session-policy-tabs-view.tsx": 545,
	"apps/web/src/routes/(messaging)/_modules/ui-message-view.tsx": 1195,
	"apps/web/src/routes/(system)/_modules/ai-provider-cards.tsx": 971,
	"apps/web/src/routes/(system)/_modules/data-hygiene-card.tsx": 831,
	"apps/web/src/routes/(system)/_modules/plugin-detail.tsx": 567,
	"apps/web/src/routes/(system)/_modules/tool-compression-settings.tsx": 918,
	"apps/web/src/routes/(tasks)/_modules/tasks-page.tsx": 919,
	"apps/web/src/routes/_modules/policy/conversation-policy-fields.tsx": 1134,
	"apps/web/src/routes/_modules/shell/chat-tree.tsx": 696,
	"packages/coding/src/sandbox.ts": 1159,
	"packages/coding/src/tanstack-workspace-runner.test.ts": 1031,
	"packages/coding/src/tanstack-workspace-runner.ts": 1392,
	"packages/contracts/src/api.ts": 2531,
	"packages/contracts/src/policy.ts": 858,
	"packages/core/src/harness/chat-host.ts": 3762,
	"packages/core/src/harness/model-port-adapter.ts": 957,
	"packages/core/src/index.test.ts": 982,
	"packages/core/src/persistence/persistence.test.ts": 1230,
	"packages/db/src/schema.ts": 1510,
	"packages/migration/src/dsh-baseline.ts": 1176,
	"packages/migration/src/normalize.ts": 2561,
	"packages/migration/src/phase9.test.ts": 940,
	"packages/migration/src/pipeline.ts": 1402,
	"packages/migration/src/session-v4.ts": 859,
	"packages/sdk/src/bridges.ts": 2296,
	"packages/sdk/src/types.ts": 1142,
	"packages/ui/src/components/agents/ai-sidebar.tsx": 972,
	"packages/ui/src/components/agents/approval-card/index.tsx": 469,
	"packages/ui/src/components/agents/message-scroller.tsx": 488,
	"packages/ui/src/components/motion/animated-sidebar.tsx": 1078,
	"packages/ui/src/components/motion/animated-toast-stack.tsx": 473,
	"packages/ui/src/components/motion/loader.tsx": 585,
	"packages/ui/src/components/motion/popover-morph.tsx": 507,
	"packages/ui/src/components/motion/select.tsx": 506,
	"packages/ui/src/components/motion/tabs.tsx": 797,
	"plugins/acp/src/artifacts.ts": 927,
	"plugins/acp/src/config.ts": 724,
	"plugins/acp/src/index.ts": 720,
	"plugins/acp/src/installer.ts": 702,
	"plugins/acp/src/process-manager.ts": 772,
	"plugins/acp/src/protocol.ts": 1502,
	"plugins/acp/src/provider.ts": 1170,
	"plugins/acp/src/ui.tsx": 1802,
	"plugins/acp/src/workspace-executor.ts": 1110,
	"plugins/mcp/src/mcp.test.ts": 1363,
	"plugins/mcp/src/service.ts": 1433,
	"plugins/mcp/src/ui.tsx": 1111,
	"plugins/onebot-napcat/src/actions.test.ts": 1029,
	"plugins/onebot-napcat/src/actions.ts": 1681,
	"plugins/onebot-napcat/src/index.ts": 901,
	"plugins/onebot-napcat/src/protocol/channel.ts": 1394,
	"plugins/onebot-napcat/src/protocol/normalize.ts": 1164,
	"plugins/proactive-scheduler/src/scheduler.test.ts": 1401,
	"plugins/proactive-scheduler/src/service.ts": 1892,
	"plugins/proactive-scheduler/src/ui.tsx": 648,
	"plugins/sticker-meme/src/import-service.ts": 892,
	"plugins/sticker-meme/src/rpc.ts": 1147,
	"plugins/sticker-meme/src/selection.ts": 769,
	"plugins/sticker-meme/src/semantic.ts": 1381,
	"plugins/sticker-meme/src/sticker-meme.test.ts": 3618,
	"plugins/sticker-meme/src/telegram-import.ts": 826,
	"plugins/sticker-meme/src/tools.ts": 958,
	"plugins/sticker-meme/src/ui.tsx": 2240,
	"plugins/video-generation/src/index.ts": 735,
	"plugins/video-generation/src/ui.tsx": 533,
	"tools/migration/src/remote-baseline.ts": 1053,
};

function normalizePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isBudgetedSourceFile(path: string): boolean {
	if (!(path.endsWith(".ts") || path.endsWith(".tsx"))) return false;
	if (path.endsWith(".d.ts") || path.endsWith(".gen.ts")) return false;
	if (path.includes("/paraglide/")) return false;
	return true;
}

export function countLines(content: string): number {
	if (content.length === 0) return 0;
	const trimmed = content.replace(/\r?\n$/u, "");
	return trimmed.split(/\r?\n/u).length;
}

export function classifyFileBudget(path: string): BudgetRule {
	const normalized = normalizePath(path);
	for (const rule of BUDGET_RULES) {
		if (rule.match(normalized)) return rule;
	}
	return BUDGET_RULES[BUDGET_RULES.length - 1]!;
}

function trackedTsFiles(root: string): string[] {
	const result = spawnSync("git", ["ls-files", "-z", "*.ts", "*.tsx"], {
		cwd: root,
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(`git ls-files failed: ${result.stderr || "unknown error"}`);
	}
	return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

export async function scanFileBudgets(options: BudgetScanOptions = {}): Promise<BudgetScanResult> {
	const root = options.root ?? process.cwd();
	const ceilings = options.legacyCeilings ?? LEGACY_LINE_CEILINGS;
	const candidates = (options.files ? [...options.files] : trackedTsFiles(root))
		.map(normalizePath)
		.filter(isBudgetedSourceFile)
		.toSorted();

	const seen = new Set<string>();
	const violations: BudgetViolation[] = [];
	const warnings: BudgetWarning[] = [];
	let filesScanned = 0;

	for (const relativePath of candidates) {
		let content: string;
		try {
			content = await fs.readFile(join(root, relativePath), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		seen.add(relativePath);
		filesScanned += 1;

		const lines = countLines(content);
		const rule = classifyFileBudget(relativePath);
		const legacyCeiling = ceilings[relativePath];

		if (legacyCeiling !== undefined) {
			if (lines <= rule.maxLines) {
				violations.push({
					path: relativePath,
					archetype: rule.archetype,
					lines,
					limit: rule.maxLines,
					reason: "stale-legacy-ceiling",
				});
			} else if (lines > legacyCeiling) {
				violations.push({
					path: relativePath,
					archetype: rule.archetype,
					lines,
					limit: legacyCeiling,
					reason: "exceeds-legacy-ceiling",
				});
			}
			continue;
		}

		if (lines > rule.maxLines) {
			violations.push({
				path: relativePath,
				archetype: rule.archetype,
				lines,
				limit: rule.maxLines,
				reason: "exceeds-budget",
			});
		} else if (lines > rule.warnLines) {
			warnings.push({
				path: relativePath,
				archetype: rule.archetype,
				lines,
				warnLines: rule.warnLines,
				maxLines: rule.maxLines,
			});
		}
	}

	if (options.files === undefined) {
		for (const [legacyPath, ceiling] of Object.entries(ceilings)) {
			if (!seen.has(legacyPath)) {
				const rule = classifyFileBudget(legacyPath);
				violations.push({
					path: legacyPath,
					archetype: rule.archetype,
					lines: 0,
					limit: ceiling,
					reason: "missing-legacy-file",
				});
			}
		}
	}

	return { filesScanned, violations, warnings };
}

function formatViolation(violation: BudgetViolation): string {
	switch (violation.reason) {
		case "exceeds-budget":
			return `${violation.path} (${violation.archetype}): ${violation.lines} lines exceeds hard limit ${violation.limit}`;
		case "exceeds-legacy-ceiling":
			return `${violation.path} (${violation.archetype}): ${violation.lines} lines exceeds legacy ratchet ceiling ${violation.limit}`;
		case "stale-legacy-ceiling":
			return `${violation.path} (${violation.archetype}): ${violation.lines} lines is within hard limit ${violation.limit}; remove it from LEGACY_LINE_CEILINGS`;
		case "missing-legacy-file":
			return `${violation.path} (${violation.archetype}): file no longer exists; remove it from LEGACY_LINE_CEILINGS`;
	}
}

if (import.meta.main) {
	const result = await scanFileBudgets();
	if (result.violations.length > 0) {
		for (const violation of result.violations) {
			console.error(`File budget violation: ${formatViolation(violation)}`);
		}
		process.exit(1);
	}
	console.log(
		`File budget check passed: ${result.filesScanned} TS/TSX files (${Object.keys(LEGACY_LINE_CEILINGS).length} legacy ratchet ceilings, ${result.warnings.length} soft warnings)`,
	);
}
