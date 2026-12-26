import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

const REQUIRED_PR1_PR2_FILES = [
	"packages/contracts/src/surface-control-mode.ts",
	"packages/contracts/src/motor-timeline.ts",
	"packages/contracts/src/reflex-rules.ts",
	"packages/contracts/src/coord-ledger.ts",
	"packages/contracts/src/plane-capabilities.ts",
	"apps/server/src/services/realtime/action-age-gate.ts",
	"apps/server/src/services/realtime/input-lease-watchdog.ts",
	"apps/server/src/services/realtime/coord-transform-ledger.ts",
	"apps/server/src/services/realtime/motor-timeline-player.ts",
	"apps/server/src/services/goals/surface-control-mode.ts",
	"apps/server/src/services/goals/realtime-cadence-controller.ts",
	"apps/server/src/services/goals/reflex-rule-engine.ts",
	"plugins/device-control/src/safety/exec-mode-gate.ts",
] as const;

const PR3_COHORT_FILES = [
	"tools/device-node/src/drivers/scrcpy-control-codec.ts",
	"tools/device-node/src/drivers/maatouch-protocol.ts",
	"tools/device-node/src/drivers/android-touch-router.ts",
] as const;

const PR4_COHORT_FILES = [
	"packages/contracts/src/plane-binding.ts",
	"apps/server/src/services/realtime/hybrid-plane-coordinator.ts",
	"apps/server/src/services/realtime/cross-plane-gate.ts",
	"apps/server/src/services/realtime/screencap-circuit-breaker.ts",
] as const;

const DYNAMIC_DISCOVERY_DIRS: readonly {
	readonly dir: string;
	readonly filenameFilter?: RegExp | undefined;
}[] = [
	{ dir: "plugins/device-control/src/safety" },
	{
		dir: "packages/contracts/src",
		filenameFilter:
			/^(surface-control-mode|motor-timeline|reflex-rules|coord-ledger|plane-capabilities|plane-binding)\.ts$/,
	},
	{
		dir: "apps/server/src/services/realtime",
		filenameFilter:
			/^(action-age-gate|input-lease-watchdog|coord-transform-ledger|motor-timeline-player|hybrid-plane-coordinator|cross-plane-gate|screencap-circuit-breaker)\.ts$/,
	},
	{
		dir: "apps/server/src/services/goals",
		filenameFilter: /^(surface-control-mode|realtime-cadence-controller|reflex-rule-engine)\.ts$/,
	},
	{
		dir: "tools/device-node/src/drivers",
		filenameFilter: /^(scrcpy-control-codec|maatouch-protocol|android-touch-router)\.ts$/,
	},
];

const FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
	{
		label: "hardcoded game or publisher names",
		pattern:
			/\b(arknights|genshin|minecraft|hypergryph|mihoyo|hoyoverse|valorant|fortnite|pubg)\b/i,
	},
	{
		label: "hardcoded desktop or media app lists",
		pattern: /\b(chrome|firefox|vscode|libreoffice|steam|lutris|vlc|mpv)\b/i,
	},
	{
		label: "reverse-domain application package identifiers",
		pattern: /\b(?:com|org|net|jp|cn|kr)\.[a-z0-9_]{2,}\.[a-z0-9_.]{2,}\b/i,
	},
	{
		label: "hardcoded natural-language objective routing regexes",
		pattern:
			/(REALTIME_GAME_APP_RE|REALTIME_CANVAS_OBJECTIVE_RE|CLI_BATCH_OBJECTIVE_RE|OPEN_GUI_APP_RE)/,
	},
	{
		label: "hardcoded CJK objective or game keywords",
		pattern: /(部署干员|批量重命名|打关卡|明日方舟|原神)/,
	},
	{
		label: "command-string or synthetic-input CLI bypass literals",
		pattern:
			/\b(xdotool|ydotool|kdotool|pyautogui|wmctrl|sendevent|adb\s+shell\s+input|waydroid\s+shell|monkey\s+-p)\b/i,
	},
];

/**
 * Strips comments while preserving string literals, then folds adjacent
 * string literal concatenations (`"xdo" + "tool"` -> `"xdotool"`) so trivial
 * split-literal obfuscation cannot evade static auditing.
 */
export function normalizeSourceForHardcodingAudit(rawSource: string): string {
	const stripped = rawSource.replace(
		/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		(_match, literal: string | undefined) => literal ?? " ",
	);
	let folded = stripped;
	for (let pass = 0; pass < 4; pass += 1) {
		const next = folded
			.replace(/"([^"\\]*)"\s*\+\s*"([^"\\]*)"/g, '"$1$2"')
			.replace(/'([^'\\]*)'\s*\+\s*'([^'\\]*)'/g, "'$1$2'");
		if (next === folded) break;
		folded = next;
	}
	return folded;
}

export function scanSourceForHardcodingViolations(relPath: string, rawSource: string): string[] {
	const normalized = normalizeSourceForHardcodingAudit(rawSource);
	const violations: string[] = [];
	for (const rule of FORBIDDEN_PATTERNS) {
		if (rule.pattern.test(normalized)) {
			violations.push(`${relPath}: matched forbidden rule (${rule.label})`);
		}
	}
	return violations;
}

function collectAuditedFiles(): { readonly files: string[]; readonly missingErrors: string[] } {
	const missingErrors: string[] = [];
	const discovered = new Set<string>();

	for (const relPath of REQUIRED_PR1_PR2_FILES) {
		if (!existsSync(resolve(REPO_ROOT, relPath))) {
			missingErrors.push(`${relPath}: required audited file is missing`);
		} else {
			discovered.add(relPath);
		}
	}

	for (const cohort of [PR3_COHORT_FILES, PR4_COHORT_FILES]) {
		const present = cohort.filter((p) => existsSync(resolve(REPO_ROOT, p)));
		if (present.length > 0 && present.length < cohort.length) {
			for (const relPath of cohort) {
				if (!existsSync(resolve(REPO_ROOT, relPath))) {
					missingErrors.push(`${relPath}: partial PR cohort missing expected audited file`);
				}
			}
		}
		for (const relPath of present) {
			discovered.add(relPath);
		}
	}

	for (const spec of DYNAMIC_DISCOVERY_DIRS) {
		const absDir = resolve(REPO_ROOT, spec.dir);
		if (!existsSync(absDir)) continue;
		for (const entry of readdirSync(absDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
				continue;
			}
			if (spec.filenameFilter && !spec.filenameFilter.test(entry.name)) {
				continue;
			}
			discovered.add(relative(REPO_ROOT, join(absDir, entry.name)));
		}
	}

	return { files: [...discovered].toSorted(), missingErrors };
}

describe("Computer Use 3.0 v2 static zero-hardcoding CI audit", () => {
	test("all required and dynamically discovered modules exist and contain zero hardcoded rules", () => {
		const { files, missingErrors } = collectAuditedFiles();
		expect(missingErrors).toEqual([]);
		expect(files.length).toBeGreaterThanOrEqual(REQUIRED_PR1_PR2_FILES.length);

		const violations: string[] = [];
		for (const relPath of files) {
			const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
			violations.push(...scanSourceForHardcodingViolations(relPath, source));
		}

		expect(violations).toEqual([]);
	});

	test("scanner catches package IDs, CLI injection bypasses, and split-string concatenations while ignoring comments", () => {
		expect(
			scanSourceForHardcodingViolations(
				"synthetic.ts",
				'// Never fall back to adb shell input or hardcode arknights\nexport const ok = "capability_only";\n',
			),
		).toEqual([]);

		expect(
			scanSourceForHardcodingViolations("pkg.ts", 'const target = "com.examplevendor.samplegame";')
				.length,
		).toBeGreaterThan(0);

		expect(
			scanSourceForHardcodingViolations("concat.ts", 'const cmd = "xdo" + "tool";').length,
		).toBeGreaterThan(0);

		expect(
			scanSourceForHardcodingViolations(
				"adb-bypass.ts",
				'const fallback = "adb shell " + "input tap 10 20";',
			).length,
		).toBeGreaterThan(0);
	});
});
