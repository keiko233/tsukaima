import type { GitCli } from "./git.ts";

/**
 * Hardened git configuration and environment for commands that inspect or mutate a
 * model-writable worktree. Disables hooks, signing, fsmonitor, external diff/textconv,
 * editors, pagers, global/system gitconfig, and any filter/diff/merge drivers configured
 * in local or worktree git config.
 */
export const HARDENED_GIT_ENV: Readonly<Record<string, string>> = {
	EDITOR: "/bin/false",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_EDITOR: "/bin/false",
	GIT_PAGER: "cat",
	GIT_TERMINAL_PROMPT: "0",
	PAGER: "cat",
	VISUAL: "/bin/false",
};

const BASE_HARDENED_ARGS: readonly string[] = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.attributesFile=/dev/null",
	"-c",
	"core.editor=/bin/false",
	"-c",
	"core.pager=cat",
	"-c",
	"core.sshCommand=",
	"-c",
	"core.askPass=",
	"-c",
	"core.alternateRefsCommand=",
	"-c",
	"diff.external=",
	"-c",
	"commit.gpgSign=false",
	"-c",
	"tag.gpgSign=false",
	"-c",
	"gpg.program=/bin/false",
	"-c",
	"gc.auto=0",
	"-c",
	"maintenance.auto=false",
	"-c",
	"protocol.file.allow=never",
];

function neutralizationOverride(rawKey: string): string | null {
	const key = rawKey.toLowerCase();
	if (key.startsWith("filter.")) {
		if (key.endsWith(".clean") || key.endsWith(".smudge") || key.endsWith(".process")) {
			return `${rawKey}=`;
		}
		if (key.endsWith(".required")) {
			return `${rawKey}=false`;
		}
		return null;
	}
	if (key.startsWith("diff.")) {
		if (key.endsWith(".command") || key.endsWith(".textconv") || key.endsWith(".external")) {
			return `${rawKey}=`;
		}
		return null;
	}
	if (key.startsWith("merge.") && key.endsWith(".driver")) {
		return `${rawKey}=`;
	}
	if (key.startsWith("credential.") && key.endsWith(".helper")) {
		return `${rawKey}=`;
	}
	if (key.startsWith("gpg.") && key.endsWith(".program")) {
		return `${rawKey}=/bin/false`;
	}
	return null;
}

/**
 * Inspect local + worktree git config (without global/system config) and return `-c` arguments
 * that neutralize every hook, fsmonitor, signing, filter, diff, merge, and credential hook
 * before running a command against `repositoryPath`.
 */
export async function buildHardenedGitArgs(
	gitCli: GitCli,
	repositoryPath: string,
	options: { readonly timeoutMs?: number } = {},
): Promise<readonly string[]> {
	const args: string[] = [...BASE_HARDENED_ARGS];
	const configList = await gitCli.exec(
		["-C", repositoryPath, ...BASE_HARDENED_ARGS, "config", "--name-only", "-z", "--list"],
		{
			env: HARDENED_GIT_ENV,
			timeoutMs: options.timeoutMs ?? 15_000,
		},
	);
	if (configList.exitCode !== 0) {
		return args;
	}
	const seen = new Set<string>(BASE_HARDENED_ARGS.filter((_, idx) => idx % 2 === 1));
	for (const entry of configList.stdout.split("\0")) {
		if (entry.length === 0) continue;
		const override = neutralizationOverride(entry);
		if (override === null || seen.has(override)) continue;
		seen.add(override);
		args.push("-c", override);
	}
	return args;
}
