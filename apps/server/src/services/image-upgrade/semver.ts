const STRICT_SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export interface ParsedSemver {
	readonly core: readonly [number, number, number];
	readonly prerelease: readonly string[];
}

/**
 * Strict SemVer without build metadata. Registry tags cannot contain `+`, so a tag that does not
 * match is not a release tag (`latest`, `edge`, `sha-…`, `buildcache-…`) and must be ignored.
 */
export function parseSemver(value: string): ParsedSemver | undefined {
	const match = STRICT_SEMVER.exec(value.trim());
	if (match === null) return undefined;
	return {
		core: [Number(match[1]), Number(match[2]), Number(match[3])],
		prerelease: match[4] === undefined ? [] : match[4].split("."),
	};
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
	// A release outranks any of its prereleases.
	if (left.length === 0 && right.length === 0) return 0;
	if (left.length === 0) return 1;
	if (right.length === 0) return -1;
	for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
		const leftPart = left[index] ?? "";
		const rightPart = right[index] ?? "";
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
	if (left.length === right.length) return 0;
	return left.length < right.length ? -1 : 1;
}

/** Orders two strict SemVer strings; returns `undefined` when either is not strict SemVer. */
export function compareSemver(left: string, right: string): -1 | 0 | 1 | undefined {
	const a = parseSemver(left);
	const b = parseSemver(right);
	if (a === undefined || b === undefined) return undefined;
	for (const index of [0, 1, 2] as const) {
		const difference = a.core[index] - b.core[index];
		if (difference !== 0) return difference < 0 ? -1 : 1;
	}
	const pre = comparePrerelease(a.prerelease, b.prerelease);
	return pre < 0 ? -1 : pre > 0 ? 1 : 0;
}

export function isPrerelease(value: string): boolean {
	return (parseSemver(value)?.prerelease.length ?? 0) > 0;
}
