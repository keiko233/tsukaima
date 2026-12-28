#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
	DEFAULT_PATH_ALLOWLIST,
	scanSensitiveContent,
	type PathAllowlistEntry,
	type SecretFinding,
} from "../../packages/coding/src/sensitive-files.ts";

export {
	DEFAULT_PATH_ALLOWLIST,
	scanSensitiveContent as scanContent,
	type PathAllowlistEntry,
	type SecretFinding,
};

export interface ScanOptions {
	readonly root?: string;
	/** Explicit repository-relative paths; when absent, `git ls-files` supplies the list. */
	readonly files?: readonly string[];
	readonly pathAllowlist?: readonly PathAllowlistEntry[];
}

export interface ScanResult {
	readonly filesScanned: number;
	readonly findings: readonly SecretFinding[];
}

export function listTrackedFiles(root: string): string[] {
	const result = spawnSync("git", ["ls-files", "-z"], {
		cwd: root,
		encoding: "buffer",
		maxBuffer: 32 * 1024 * 1024,
	});
	if (result.status !== 0) {
		const message = result.stderr?.toString().trim() || "git ls-files failed";
		throw new Error(`Cannot list tracked files: ${message}`);
	}
	return result.stdout
		.toString()
		.split("\0")
		.filter((path) => path.length > 0);
}

export async function scanRepository(options: ScanOptions = {}): Promise<ScanResult> {
	const root = options.root ?? process.cwd();
	const files = options.files ?? listTrackedFiles(root);
	const allowlist = options.pathAllowlist ?? DEFAULT_PATH_ALLOWLIST;
	const findings: SecretFinding[] = [];
	let filesScanned = 0;
	for (const relativePath of files) {
		const absolutePath = join(root, relativePath);
		const stats = await fs.stat(absolutePath).catch(() => null);
		if (stats === null || !stats.isFile()) continue;
		const bytes = await fs.readFile(absolutePath);
		if (bytes.includes(0)) continue;
		filesScanned += 1;
		const content = bytes.toString("utf8");
		findings.push(...scanSensitiveContent(relativePath.replaceAll("\\", "/"), content, allowlist));
	}
	return {
		filesScanned,
		findings: findings.toSorted(
			(left, right) =>
				left.path.localeCompare(right.path) ||
				left.line - right.line ||
				left.rule.localeCompare(right.rule),
		),
	};
}

export function formatFinding(finding: SecretFinding): string {
	return `${finding.path}:${finding.line} ${finding.rule}`;
}

export async function main(root = process.cwd()): Promise<number> {
	const result = await scanRepository({ root });
	if (result.findings.length === 0) {
		process.stdout.write(`Secret scan passed: ${result.filesScanned} tracked files\n`);
		return 0;
	}
	process.stderr.write(
		`Secret scan failed: ${result.findings.length} finding(s) in ${result.filesScanned} tracked files\n`,
	);
	for (const finding of result.findings) {
		process.stderr.write(`${formatFinding(finding)}\n`);
	}
	return 1;
}

if (import.meta.main) {
	process.exitCode = await main();
}
