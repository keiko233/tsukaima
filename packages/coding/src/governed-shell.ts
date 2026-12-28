export const GOVERNED_SHELL_MAX_COMMAND_LENGTH = 8 * 1024;
export const WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
export const WORKSPACE_DEFAULT_TIMEOUT_MS = 120_000;
export const WORKSPACE_DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_DEFAULT_MAX_WRITE_BYTES = 1024 * 1024;

export class GovernedShellError extends Error {
	constructor(message: string) {
		super(`governed_shell_rejected: ${message}`);
		this.name = "GovernedShellError";
	}
}

export interface GovernedShellCommand {
	readonly args: readonly string[];
	readonly command: string;
	readonly raw: string;
}

const SHELL_METACHARACTERS = new Set([
	"$",
	"&",
	"(",
	")",
	"*",
	"?",
	"[",
	"]",
	"{",
	"}",
	"#",
	";",
	"<",
	">",
	"`",
	"|",
	"~",
]);

/**
 * Parse the intentionally small shell grammar accepted by the governed `bash` tool.
 *
 * The grammar is one simple command: an allowlisted executable followed by literal argv. Quotes
 * group whitespace, and backslash escapes the next character. Command separators, pipelines,
 * redirection, command substitution, variable expansion, globs, brace expansion, comments, and
 * newlines are rejected. The parsed tokens are spawned directly, so no shell ever sees the input.
 */
export function parseGovernedShellCommand(input: string): GovernedShellCommand {
	const raw = input.trim();
	if (raw.length === 0) throw new GovernedShellError("command is empty");
	if (raw.length > GOVERNED_SHELL_MAX_COMMAND_LENGTH) {
		throw new GovernedShellError(`command exceeds ${GOVERNED_SHELL_MAX_COMMAND_LENGTH} characters`);
	}
	if (/[\0\r\n]/u.test(raw)) {
		throw new GovernedShellError("command contains a line break or null byte");
	}

	const tokens: string[] = [];
	let token = "";
	let hasToken = false;
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < raw.length; index++) {
		const character = raw[index]!;
		if (quote === "'") {
			if (character === "'") {
				quote = undefined;
			} else {
				token += character;
			}
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (character === '"') {
				quote = undefined;
			} else if (character === "\\") {
				const next = raw[++index];
				if (next === undefined) throw new GovernedShellError("unterminated escape");
				token += next;
			} else if (character === "$" || character === "`") {
				throw new GovernedShellError("variable and command expansion are not allowed");
			} else {
				token += character;
			}
			hasToken = true;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			hasToken = true;
			continue;
		}
		if (character === "\\") {
			const next = raw[++index];
			if (next === undefined) throw new GovernedShellError("unterminated escape");
			token += next;
			hasToken = true;
			continue;
		}
		if (/\s/u.test(character)) {
			if (hasToken) {
				tokens.push(token);
				token = "";
				hasToken = false;
			}
			continue;
		}
		if (SHELL_METACHARACTERS.has(character)) {
			throw new GovernedShellError(`shell metacharacter "${character}" is not allowed`);
		}
		token += character;
		hasToken = true;
	}
	if (quote !== undefined) throw new GovernedShellError("unterminated quote");
	if (hasToken) tokens.push(token);
	const command = tokens[0];
	if (command === undefined) throw new GovernedShellError("command is empty");
	if (command.includes("/") || command.includes("\\")) {
		throw new GovernedShellError("command must be an allowlisted executable name, not a path");
	}
	return { args: tokens.slice(1), command, raw };
}

/** Build the workspace system prompt from the resolved execution policy. */
export function buildWorkspaceSystemPrompt(options: {
	readonly allowHostRead: boolean;
	readonly bashMode: "governed" | "sandbox-shell" | "host";
	readonly sandboxMode: boolean;
}): string {
	const role = options.sandboxMode
		? "You are a coding assistant working inside one governed scratch workspace."
		: "You are a coding assistant working inside one governed task worktree.";
	const fileBoundary = options.allowHostRead
		? "Use the read, edit, write, and bash tools inside this worktree; read may also inspect absolute host paths outside the worktree, while edit and write stay strictly inside the worktree."
		: "Use the read, edit, write, and bash tools only on files inside this worktree.";
	const bash =
		options.bashMode === "sandbox-shell"
			? "Run bash commands inside this isolated offline sandbox (standard shell features like pipes, redirection, globs, and installed utilities are supported)."
			: options.bashMode === "host"
				? "Run bash commands in the worktree (standard shell features are supported in a scrubbed environment)."
				: "Run one simple command per bash call: shell operators, pipes, globs, and redirection are rejected.";
	return [
		role,
		fileBoundary,
		bash,
		"Finish by stating what you changed and what still needs the user's attention.",
	].join("\n");
}
