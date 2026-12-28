import { realpath } from "node:fs/promises";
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

const MAX_CONFIG_LIST_BYTES = 1024 * 1024;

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
	"-c",
	"rerere.enabled=false",
	"-c",
	"rerere.autoupdate=false",
	"-c",
	"merge.autoStash=false",
	"-c",
	"rebase.autoStash=false",
	"-c",
	"merge.verifySignatures=false",
	"-c",
	"merge.renormalize=false",
];

const OVERRIDE_PREFIXES = ["filter.", "diff.", "merge.", "credential.", "gpg."] as const;

export class HardenedGitConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HardenedGitConfigError";
	}
}

/**
 * Command-scoped `safe.directory` entries so `GIT_CONFIG_GLOBAL=/dev/null` does not break
 * repositories owned by another uid (such as host checkouts mounted into a container).
 */
export async function safeDirectoryArgs(repositoryPath: string): Promise<readonly string[]> {
	const real = await realpath(repositoryPath).catch(() => undefined);
	const candidates = [repositoryPath];
	if (real !== undefined && real !== repositoryPath) {
		candidates.push(real);
	}
	const args: string[] = [];
	for (const candidate of candidates) {
		if (candidate.includes("\0") || candidate.includes("\n") || candidate.includes("\r")) {
			throw new HardenedGitConfigError("Repository path contains invalid control characters");
		}
		args.push("-c", `safe.directory=${candidate}`);
	}
	return args;
}

function isSensitiveConfigKey(lowerKey: string): boolean {
	return OVERRIDE_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
}

function neutralizationOverride(rawKey: string): string | null {
	const key = rawKey.toLowerCase();
	if (isSensitiveConfigKey(key)) {
		// git splits `-c key=value` at the first `=`; a subsection containing `=` or a newline
		// cannot be safely neutralized via `-c`, so fail closed.
		if (rawKey.includes("=") || rawKey.includes("\n") || rawKey.includes("\r")) {
			throw new HardenedGitConfigError(
				`Unsupported git config key cannot be safely neutralized: ${rawKey.replaceAll(/[\r\n]+/gu, " ")}`,
			);
		}
	}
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
 * before running a command against `repositoryPath`. Fails closed on any config read error,
 * truncation, or key that cannot be safely overridden with `-c`.
 */
export async function buildHardenedGitArgs(
	gitCli: GitCli,
	repositoryPath: string,
	options: { readonly timeoutMs?: number } = {},
): Promise<readonly string[]> {
	const safeDirArgs = await safeDirectoryArgs(repositoryPath);
	const baseArgs: string[] = [...safeDirArgs, ...BASE_HARDENED_ARGS];
	const configList = await gitCli.exec(
		["-C", repositoryPath, ...baseArgs, "config", "--name-only", "-z", "--list"],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: MAX_CONFIG_LIST_BYTES,
			timeoutMs: options.timeoutMs ?? 15_000,
		},
	);
	if (configList.exitCode !== 0 || configList.stdoutTruncated) {
		throw new HardenedGitConfigError(
			configList.stdoutTruncated
				? "Git config listing exceeded safety limit"
				: `Failed to read git config: ${configList.stderr.trim() || `exit ${configList.exitCode}`}`,
		);
	}
	if (configList.stdout.length > 0 && !configList.stdout.endsWith("\0")) {
		throw new HardenedGitConfigError("Git config listing was incomplete");
	}
	const args: string[] = [...baseArgs];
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
