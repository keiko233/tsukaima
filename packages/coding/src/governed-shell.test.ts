import { describe, expect, test } from "bun:test";
import {
	GOVERNED_SHELL_MAX_COMMAND_LENGTH,
	GovernedShellError,
	parseGovernedShellCommand,
} from "./governed-shell.ts";

describe("parseGovernedShellCommand", () => {
	test("keeps quoting and escapes as literal argv", () => {
		const parsed = parseGovernedShellCommand("echo 'a $b' \"c d\" e\\ f");
		expect(parsed.command).toBe("echo");
		expect(parsed.args).toEqual(["a $b", "c d", "e f"]);
	});

	test("allows regex characters inside quotes", () => {
		const parsed = parseGovernedShellCommand('rg "a[0-9]+" src');
		expect(parsed.command).toBe("rg");
		expect(parsed.args).toEqual(["a[0-9]+", "src"]);
	});

	test.each([
		["echo hi | cat", "metacharacter"],
		["echo $(whoami)", "metacharacter"],
		["echo `id`", "metacharacter"],
		["echo hi > out.txt", "metacharacter"],
		["echo *", "metacharacter"],
		["echo hi\nrm -rf /", "line break"],
		["/bin/echo hi", "allowlisted executable"],
		["echo 'unterminated", "unterminated quote"],
		["", "command is empty"],
	] as const)("rejects %p", (command, expected) => {
		expect(() => parseGovernedShellCommand(command)).toThrow(GovernedShellError);
		expect(() => parseGovernedShellCommand(command)).toThrow(expected);
	});

	test("bounds command length", () => {
		expect(() =>
			parseGovernedShellCommand(`echo ${"a".repeat(GOVERNED_SHELL_MAX_COMMAND_LENGTH)}`),
		).toThrow(GovernedShellError);
	});
});
