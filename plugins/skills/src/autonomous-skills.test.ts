import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_STALE_AFTER_MS, skillsSnapshotSchema } from "@tsukaima/contracts";
import {
	createPluginContext,
	type AuditEntry,
	type PluginContext,
	type PluginLogger,
} from "@tsukaima/sdk";
import {
	SKILLS_INSTALL_TOOL,
	SKILLS_LOAD_TOOL,
	SKILLS_PATCH_TOOL,
	SkillCatalog,
	SkillUsageStore,
	parseSkillsConfig,
	skillsManifest,
	skillsPlugin,
	validateCategory,
} from "./index.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

async function fixture(): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-auto-skills-"));
	directories.push(dir);
	return dir;
}

const quietLogger: PluginLogger = {
	debug: () => {},
	error: () => {},
	info: () => {},
	trace: () => {},
	warn: () => {},
};

function makeContext(
	settingsValue: Record<string, unknown>,
	audits: AuditEntry[] = [],
): PluginContext {
	return createPluginContext({
		audit: { record: async (entry) => void audits.push(entry) },
		grantedPermissions: skillsManifest.permissions,
		logger: quietLogger,
		manifest: skillsManifest,
		pluginId: "skills",
		settings: {
			get: async () => settingsValue,
			onChange: () => () => {},
		},
	});
}

async function invoke(
	context: PluginContext,
	name: string,
	input: Record<string, unknown>,
	caller: Record<string, unknown> = { chatKind: "webui" },
) {
	const result = await context.tools.invoke(name, input, caller);
	if (!result.ok) throw new Error(`tool invocation failed: ${result.reason}`);
	return JSON.parse(result.result.content.map((part) => part.text).join("\n")) as Record<
		string,
		unknown
	>;
}

describe("autonomous skills v2", () => {
	test("validateCategory enforces safe kebab-case paths and rejects traversal", () => {
		expect(validateCategory(undefined)).toEqual({ category: undefined, ok: true });
		expect(validateCategory("devops")).toEqual({ category: "devops", ok: true });
		expect(validateCategory("devops/ci-cd")).toEqual({ category: "devops/ci-cd", ok: true });
		expect(validateCategory("../escape").ok).toBe(false);
		expect(validateCategory("a/b/c").ok).toBe(false);
		expect(validateCategory("Bad_Name").ok).toBe(false);
	});

	test("parseSkillsConfig defaults to proactive autonomy and clamps autoNudgeToolCalls", () => {
		const defaults = parseSkillsConfig({});
		expect(defaults.autonomyMode).toBe("proactive");
		expect(defaults.autoNudgeToolCalls).toBe(5);

		const custom = parseSkillsConfig({ autoNudgeToolCalls: 99, autonomyMode: "suggest" });
		expect(custom.autonomyMode).toBe("suggest");
		expect(custom.autoNudgeToolCalls).toBe(30);

		const low = parseSkillsConfig({ autoNudgeToolCalls: 1, autonomyMode: "manual" });
		expect(low.autonomyMode).toBe("manual");
		expect(low.autoNudgeToolCalls).toBe(3);
	});

	test("renders bootstrap autonomy guidance when no skills exist yet for admins in proactive/suggest mode", async () => {
		const root = await fixture();
		const proactive = new SkillCatalog({
			config: parseSkillsConfig({ autonomyMode: "proactive", paths: [root] }),
			logger: quietLogger,
		});
		const manual = new SkillCatalog({
			config: parseSkillsConfig({ autonomyMode: "manual", paths: [root] }),
			logger: quietLogger,
		});
		await proactive.rescan();
		await manual.rescan();

		expect(proactive.renderTurnContext("chat", false)).toBeUndefined();
		const adminText = proactive.renderTurnContext("chat", true);
		expect(adminText).toBeDefined();
		expect(adminText).toContain("<skill_autonomy>");
		expect(adminText).toContain("skill_install");
		expect(manual.renderTurnContext("chat", true)).toBeUndefined();
	});

	test("installs categorized skill, patches SKILL.md and bundled file atomically, and rejects malformed patches", async () => {
		const root = await fixture();
		const audits: AuditEntry[] = [];
		const context = makeContext({ paths: [root] }, audits);
		await skillsPlugin.setup(context);
		try {
			const installed = await invoke(context, SKILLS_INSTALL_TOOL, {
				category: "devops",
				content: [
					"---",
					"name: deploy-check",
					"description: Verify deployment health",
					"---",
					"Step 1: Run health check.",
					"",
				].join("\n"),
				files: [{ content: "timeout=10\n", path: "references/defaults.txt" }],
				name: "deploy-check",
			});
			expect(installed.installed).toBe(true);
			expect(installed.category).toBe("devops");

			// Valid targeted patch on SKILL.md
			const patched = await invoke(context, SKILLS_PATCH_TOOL, {
				name: "deploy-check",
				newString: "Step 1: Run health check.\nStep 2: Verify metrics.",
				oldString: "Step 1: Run health check.",
			});
			expect(patched.patched).toBe(true);
			expect(patched.replacements).toBe(1);

			// Valid targeted patch on bundled resource
			const patchedRef = await invoke(context, SKILLS_PATCH_TOOL, {
				name: "deploy-check",
				newString: "timeout=30",
				oldString: "timeout=10",
				path: "references/defaults.txt",
			});
			expect(patchedRef.patched).toBe(true);

			// Malformed frontmatter patch must be rejected without corrupting on-disk SKILL.md
			const badPatch = await invoke(context, SKILLS_PATCH_TOOL, {
				name: "deploy-check",
				newString: "name: WRONG_NAME",
				oldString: "name: deploy-check",
			});
			expect(badPatch.error).toBe("invalid_frontmatter");

			// Missing oldString must fail cleanly
			const missing = await invoke(context, SKILLS_PATCH_TOOL, {
				name: "deploy-check",
				newString: "x",
				oldString: "does-not-exist",
			});
			expect(missing.error).toBe("old_string_not_found");

			// Non-admin caller must be denied and audited
			const denied = await invoke(
				context,
				SKILLS_PATCH_TOOL,
				{
					name: "deploy-check",
					newString: "hacked",
					oldString: "Step 2",
				},
				{ chatKind: "private", isAdmin: false, senderPlatformId: "user-1" },
			);
			expect(denied.error).toBe("admin_required");

			// Verify file on disk still has valid patched content
			const disk = await fs.readFile(join(root, "devops", "deploy-check", "SKILL.md"), "utf8");
			expect(disk).toContain("name: deploy-check");
			expect(disk).toContain("Step 2: Verify metrics.");
		} finally {
			await skillsPlugin.teardown?.(context);
		}
	});

	test("tracks usage telemetry, persistence, and 30-day staleness", async () => {
		const root = await fixture();
		let now = 1_700_000_000_000;
		const store = new SkillUsageStore({ now: () => now, rootDir: root });
		await store.recordInstall("my-skill", "agent");
		await store.recordLoad("my-skill");
		await store.recordPatch("my-skill");

		const fresh = store.usageFor("my-skill");
		expect(fresh?.authoredBy).toBe("agent");
		expect(fresh?.loadCount).toBe(1);
		expect(fresh?.patchCount).toBe(1);
		expect(fresh?.stale).toBe(false);

		// Advance past 30 days -> stale
		now += SKILL_STALE_AFTER_MS + 1_000;
		expect(store.usageFor("my-skill")?.stale).toBe(true);

		// Reload from persisted hidden file in a new store instance
		const reloaded = new SkillUsageStore({ now: () => now, rootDir: root });
		await reloaded.load();
		expect(reloaded.usageFor("my-skill")?.loadCount).toBe(1);
		expect(reloaded.usageFor("my-skill")?.patchCount).toBe(1);

		// Also verify snapshot schema accepts usage + category end-to-end
		const context = makeContext({ paths: [root] });
		await skillsPlugin.setup(context);
		try {
			await invoke(context, SKILLS_INSTALL_TOOL, {
				category: "ops",
				content: "---\nname: my-skill\ndescription: Ops skill\n---\nBody\n",
				name: "my-skill",
			});
			await context.tools.invoke(SKILLS_LOAD_TOOL, { name: "my-skill" }, { chatKind: "webui" });
			const snap = await (context.rpc as unknown as { invoke(m: string): Promise<unknown> }).invoke(
				"snapshot",
			);
			const parsed = skillsSnapshotSchema.parse(snap);
			const entry = parsed.skills.find((s) => s.name === "my-skill");
			expect(entry?.category).toBe("ops");
			expect(entry?.usage?.loadCount).toBe(2);
			expect(entry?.usage?.authoredBy).toBe("agent");
		} finally {
			await skillsPlugin.teardown?.(context);
		}
	});
});
