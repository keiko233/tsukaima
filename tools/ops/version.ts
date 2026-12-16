#!/usr/bin/env bun
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

const WORKSPACE_DIRECTORIES = ["apps", "packages", "plugins", "tools"] as const;
const CARGO_MANIFEST_RELATIVE_PATHS = ["tools/device-agent-linux/Cargo.toml"] as const;

export interface VersionMismatch {
	readonly file: string;
	readonly version: string;
}

export interface VersionCheck {
	readonly expected: string;
	readonly mismatches: readonly VersionMismatch[];
	readonly version: string;
}

export type BumpLevel = "major" | "minor" | "patch";

export function parseSemver(value: string): RegExpMatchArray | null {
	return SEMVER.exec(value.trim());
}

function comparePrerelease(left: string | undefined, right: string | undefined): number {
	if (left === undefined && right === undefined) return 0;
	if (left === undefined) return 1;
	if (right === undefined) return -1;
	const leftParts = left.split(".");
	const rightParts = right.split(".");
	for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index += 1) {
		const leftPart = leftParts[index] ?? "";
		const rightPart = rightParts[index] ?? "";
		const leftNumeric = /^\d+$/u.test(leftPart);
		const rightNumeric = /^\d+$/u.test(rightPart);
		if (leftNumeric && rightNumeric) {
			const difference = Number(leftPart) - Number(rightPart);
			if (difference !== 0) return difference < 0 ? -1 : 1;
			continue;
		}
		if (leftNumeric) return -1;
		if (rightNumeric) return 1;
		if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
	}
	if (leftParts.length === rightParts.length) return 0;
	return leftParts.length < rightParts.length ? -1 : 1;
}

/** Compare two strict SemVer values. Build metadata is ignored for precedence. */
export function compareSemver(left: string, right: string): number {
	const leftMatch = parseSemver(left);
	const rightMatch = parseSemver(right);
	if (leftMatch === null) throw new Error(`not a semantic version: ${left}`);
	if (rightMatch === null) throw new Error(`not a semantic version: ${right}`);
	for (const index of [1, 2, 3] as const) {
		const difference = Number(leftMatch[index]) - Number(rightMatch[index]);
		if (difference !== 0) return difference < 0 ? -1 : 1;
	}
	return comparePrerelease(leftMatch[4], rightMatch[4]);
}

/**
 * Every deployment must increase VERSION in strict SemVer order. The first deployment has no
 * previous version and is accepted as-is.
 */
export function assertVersionIncrease(current: string, previous?: string): void {
	if (parseSemver(current) === null) {
		throw new Error(`VERSION is not strict SemVer: ${current}`);
	}
	const normalizedPrevious = previous?.trim();
	if (normalizedPrevious === undefined || normalizedPrevious === "") return;
	if (parseSemver(normalizedPrevious) === null) {
		throw new Error(`previous deployed VERSION is not strict SemVer: ${normalizedPrevious}`);
	}
	if (compareSemver(current, normalizedPrevious) <= 0) {
		throw new Error(
			`VERSION must increase for every deployment (deployed: ${normalizedPrevious}, local: ${current})`,
		);
	}
}

/**
 * Compute the next version for the publish workflow. A prerelease suffix applies to the bumped
 * base (`minor` plus `rc.1` from `0.8.1` gives `0.9.0-rc.1`), matching how a release candidate
 * precedes the final version.
 */
export function nextVersion(current: string, level: BumpLevel, prerelease?: string): string {
	const match = parseSemver(current);
	if (match === null) throw new Error(`VERSION is not strict SemVer: ${current}`);
	let major = Number(match[1] ?? "0");
	let minor = Number(match[2] ?? "0");
	let patch = Number(match[3] ?? "0");
	switch (level) {
		case "major":
			major += 1;
			minor = 0;
			patch = 0;
			break;
		case "minor":
			minor += 1;
			patch = 0;
			break;
		case "patch":
			patch += 1;
			break;
	}
	const base = `${major}.${minor}.${patch}`;
	const suffix = prerelease?.trim() ?? "";
	if (suffix.length === 0) return base;
	if (!/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/u.test(suffix)) {
		throw new Error(`invalid prerelease identifier: ${suffix}`);
	}
	return `${base}-${suffix}`;
}

/** Existing package manifests that must carry the workspace VERSION verbatim. */
export function workspaceManifestPaths(root: string): readonly string[] {
	const paths: string[] = [];
	for (const directory of WORKSPACE_DIRECTORIES) {
		const absoluteDirectory = join(root, directory);
		if (!existsSync(absoluteDirectory)) continue;
		for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const manifest = join(absoluteDirectory, entry.name, "package.json");
			if (existsSync(manifest)) paths.push(manifest);
		}
	}
	return paths.toSorted();
}

/** Existing Cargo manifests that must carry the workspace VERSION verbatim. */
export function cargoManifestPaths(root: string): readonly string[] {
	const paths: string[] = [];
	for (const relativePath of CARGO_MANIFEST_RELATIVE_PATHS) {
		const manifest = join(root, relativePath);
		if (existsSync(manifest)) paths.push(manifest);
	}
	return paths.toSorted();
}

export function readCargoPackageField(
	content: string,
	field: "name" | "version",
): string | undefined {
	let inPackageSection = false;
	const pattern = new RegExp(`^\\s*${field}\\s*=\\s*"([^"]*)"`, "u");
	for (const line of content.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) {
			inPackageSection = /^\[package\]\s*(?:#.*)?$/u.test(trimmed);
			continue;
		}
		if (!inPackageSection) continue;
		const match = pattern.exec(line);
		if (match !== null) return match[1];
	}
	return undefined;
}

export function readCargoPackageName(content: string): string | undefined {
	return readCargoPackageField(content, "name");
}

export function readCargoPackageVersion(content: string): string | undefined {
	return readCargoPackageField(content, "version");
}

export function readCargoLockPackageVersion(
	content: string,
	packageName: string,
): string | undefined {
	let inPackageBlock = false;
	let currentName: string | undefined;
	let currentVersion: string | undefined;
	for (const line of content.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) {
			if (inPackageBlock && currentName === packageName && currentVersion !== undefined) {
				return currentVersion;
			}
			inPackageBlock = /^\[\[package\]\]\s*(?:#.*)?$/u.test(trimmed);
			currentName = undefined;
			currentVersion = undefined;
			continue;
		}
		if (!inPackageBlock) continue;
		const nameMatch = /^\s*name\s*=\s*"([^"]*)"/u.exec(line);
		if (nameMatch !== null) {
			currentName = nameMatch[1];
			if (currentName === packageName && currentVersion !== undefined) return currentVersion;
			continue;
		}
		const versionMatch = /^\s*version\s*=\s*"([^"]*)"/u.exec(line);
		if (versionMatch !== null) {
			currentVersion = versionMatch[1];
			if (currentName === packageName) return currentVersion;
		}
	}
	if (inPackageBlock && currentName === packageName) return currentVersion;
	return undefined;
}

export function updateCargoLockPackageVersion(
	content: string,
	packageName: string,
	next: string,
): string {
	const lines = content.split("\n");
	let blockStart = -1;
	let currentName: string | undefined;
	let versionLineIndex = -1;
	let updated = false;

	const flushBlock = () => {
		if (blockStart === -1 || currentName !== packageName || versionLineIndex === -1) return;
		const line = lines[versionLineIndex] ?? "";
		const match = /^(\s*version\s*=\s*")([^"]*)(".*)$/u.exec(line);
		if (match === null) return;
		lines[versionLineIndex] = `${match[1]}${next}${match[3]}`;
		updated = true;
	};

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) {
			flushBlock();
			if (updated) break;
			if (/^\[\[package\]\]\s*(?:#.*)?$/u.test(trimmed)) {
				blockStart = index;
				currentName = undefined;
				versionLineIndex = -1;
			} else {
				blockStart = -1;
			}
			continue;
		}
		if (blockStart === -1) continue;
		const nameMatch = /^\s*name\s*=\s*"([^"]*)"/u.exec(line);
		if (nameMatch !== null) {
			currentName = nameMatch[1];
			continue;
		}
		if (/^\s*version\s*=\s*"([^"]*)"/u.test(line)) {
			versionLineIndex = index;
		}
	}
	if (!updated) flushBlock();
	if (!updated) {
		throw new Error(`Cargo.lock is missing a [[package]] entry for ${packageName}`);
	}
	return lines.join("\n");
}

export function updateCargoPackageVersion(content: string, next: string): string {
	let inPackageSection = false;
	let updated = false;
	const lines = content.split("\n");
	const rewritten = lines.map((line) => {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) {
			inPackageSection = /^\[package\]\s*(?:#.*)?$/u.test(trimmed);
			return line;
		}
		if (!inPackageSection || updated) return line;
		const match = /^(\s*version\s*=\s*")([^"]*)(".*)$/u.exec(line);
		if (match === null) return line;
		updated = true;
		return `${match[1]}${next}${match[3]}`;
	});
	if (!updated) {
		throw new Error("Cargo.toml is missing a [package] version field");
	}
	return rewritten.join("\n");
}

export function checkManifestVersions(root: string, expected: string): VersionCheck {
	const mismatches: VersionMismatch[] = [];
	for (const path of workspaceManifestPaths(root)) {
		const manifest = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
		const version = typeof manifest.version === "string" ? manifest.version : "(missing)";
		if (version !== expected) {
			mismatches.push({ file: forkFileName(path.slice(root.length + 1)), version });
		}
	}
	for (const path of cargoManifestPaths(root)) {
		const content = readFileSync(path, "utf8");
		const version = readCargoPackageVersion(content) ?? "(missing)";
		if (version !== expected) {
			mismatches.push({ file: forkFileName(path.slice(root.length + 1)), version });
		}
		const lockPath = join(dirname(path), "Cargo.lock");
		const packageName = readCargoPackageName(content);
		if (existsSync(lockPath) && packageName !== undefined) {
			const lockVersion =
				readCargoLockPackageVersion(readFileSync(lockPath, "utf8"), packageName) ?? "(missing)";
			if (lockVersion !== expected) {
				mismatches.push({
					file: forkFileName(lockPath.slice(root.length + 1)),
					version: lockVersion,
				});
			}
		}
	}
	return { expected, mismatches, version: expected };
}

export function forkFileName(file: string): string {
	return file.replaceAll("\\", "/");
}

/**
 * Strict deployment bump. It updates VERSION and every workspace package manifest together so a
 * built image can never disagree with the packages it ships.
 */
export function bumpVersions(root: string, next: string): readonly string[] {
	if (parseSemver(next) === null) throw new Error(`not a semantic version: ${next}`);
	const changed: string[] = [];
	const versionPath = join(root, "VERSION");
	const current = readFileSync(versionPath, "utf8").trim();
	if (parseSemver(current) === null) throw new Error(`VERSION is not strict SemVer: ${current}`);
	if (compareSemver(next, current) <= 0) {
		throw new Error(`next version ${next} must be greater than current VERSION ${current}`);
	}
	writeFileSync(versionPath, `${next}\n`);
	changed.push("VERSION");
	for (const path of workspaceManifestPaths(root)) {
		const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		if (manifest.version === next) continue;
		manifest.version = next;
		writeFileSync(path, `${JSON.stringify(manifest, null, "\t")}\n`);
		changed.push(forkFileName(path.slice(root.length + 1)));
	}
	for (const path of cargoManifestPaths(root)) {
		const content = readFileSync(path, "utf8");
		if (readCargoPackageVersion(content) !== next) {
			writeFileSync(path, updateCargoPackageVersion(content, next));
			changed.push(forkFileName(path.slice(root.length + 1)));
		}
		const lockPath = join(dirname(path), "Cargo.lock");
		const packageName = readCargoPackageName(content);
		if (existsSync(lockPath) && packageName !== undefined) {
			const lockContent = readFileSync(lockPath, "utf8");
			if (readCargoLockPackageVersion(lockContent, packageName) !== next) {
				writeFileSync(lockPath, updateCargoLockPackageVersion(lockContent, packageName, next));
				changed.push(forkFileName(lockPath.slice(root.length + 1)));
			}
		}
	}
	return changed;
}

function usage(): string {
	return `Usage: bun tools/ops/version.ts <command> [options]

Commands:
  show                                Print the current VERSION.
  bump <X.Y.Z>                        Update VERSION and every workspace manifest together.
  next <major|minor|patch>            Print the next version without changing anything.
      [--prerelease <id>]             Append a prerelease suffix, for example rc.1.
  check                               Validate VERSION and workspace manifest consistency.
  require-bump [--previous <version>] Fail unless VERSION is a strict SemVer increase.
  workspace-paths                     Print manifest paths validated by check.

Policy: every deployment increases VERSION using strict SemVer. Releases are published by
.github/workflows/publish.yml, which bumps VERSION, writes CHANGELOG.md, tags, and creates the
GitHub release.`;
}

function option(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, "../..");
	const argv = process.argv.slice(2);
	const command = argv[0] ?? "show";
	try {
		if (command === "show") {
			console.log(readFileSync(join(root, "VERSION"), "utf8").trim());
		} else if (command === "bump") {
			const next = argv[1];
			if (next === undefined)
				throw new Error("bump requires a semantic version, for example 0.1.1");
			const changed = bumpVersions(root, next);
			console.log(changed.length === 0 ? `already at ${next}` : `bumped:\n${changed.join("\n")}`);
		} else if (command === "next") {
			const level = argv[1];
			if (level !== "major" && level !== "minor" && level !== "patch") {
				throw new Error("next requires major, minor, or patch");
			}
			const current = readFileSync(join(root, "VERSION"), "utf8").trim();
			console.log(nextVersion(current, level, option(argv, "--prerelease")));
		} else if (command === "check") {
			const version = readFileSync(join(root, "VERSION"), "utf8").trim();
			if (parseSemver(version) === null) throw new Error(`VERSION is not semantic: ${version}`);
			const result = checkManifestVersions(root, version);
			if (result.mismatches.length > 0) {
				throw new Error(
					[
						`workspace manifests disagree with VERSION ${version}:`,
						...result.mismatches.map((entry) => `  ${entry.file}: ${entry.version}`),
						"Run `bun run version:bump <X.Y.Z>` to update VERSION and every manifest together.",
					].join("\n"),
				);
			}
			console.log(`version ${version} is consistent`);
		} else if (command === "require-bump") {
			const version = readFileSync(join(root, "VERSION"), "utf8").trim();
			assertVersionIncrease(version, option(argv, "--previous"));
			console.log(`version ${version} is a valid deployment bump`);
		} else if (command === "workspace-paths") {
			for (const path of [...workspaceManifestPaths(root), ...cargoManifestPaths(root)])
				console.log(forkFileName(path.slice(root.length + 1)));
		} else if (command === "help" || command === "--help" || command === "-h") {
			console.log(usage());
		} else {
			throw new Error(`unknown command: ${command}\n\n${usage()}`);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
