import { runManagedProcess, SCRUBBED_COMMAND_ENV } from "@tsukaima/coding";

const TIMEOUT_MS = 30_000;

/**
 * Runs one bounded media tool over a private temporary directory and returns its stdout. Parsing
 * untrusted files in a child process keeps a damaged one from blocking or crashing the server.
 */
export async function runMediaProcess(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<string> {
	const result = await runManagedProcess({
		args,
		command,
		cwd,
		env: SCRUBBED_COMMAND_ENV,
		maxOutputBytes: 16 * 1024,
		timeoutMs: TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("the conversion timed out");
	if (result.exitCode !== 0) {
		const detail = result.stderr.trim().slice(-300);
		throw new Error(detail.length > 0 ? detail : `the converter exited with ${result.exitCode}`);
	}
	return result.stdout;
}
