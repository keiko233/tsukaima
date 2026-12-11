import {
	MEMORY_VFS_MAX_PATH_CHARS,
	MEMORY_VFS_MAX_SEGMENTS,
	type MemoryVfsScope,
} from "@tsukaima/contracts";

const VALID_SEGMENT_PATTERN = /^[\p{L}\p{N}._-]{1,80}$/u;

function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export interface ParsedVfsPathWithFragment {
	readonly rawPath: string;
	readonly section?: string | undefined;
}

export type ResolvedVfsPrefixFilter =
	| { readonly kind: "all" }
	| { readonly kind: "scope"; readonly scope: MemoryVfsScope }
	| {
			readonly kind: "mount";
			readonly ownerSelector: "current_chat" | string;
			readonly prefix: string;
			readonly scope: MemoryVfsScope;
	  };

export interface ResolvedVfsFileTarget {
	readonly mountPath: string;
	readonly ownerId: string;
	readonly scope: MemoryVfsScope;
	readonly vfsPath: string;
}

export function parsePathWithFragment(input: string): ParsedVfsPathWithFragment {
	const trimmed = input.trim();
	const hashIndex = trimmed.indexOf("#");
	if (hashIndex === -1) return { rawPath: trimmed };
	const rawPath = trimmed.slice(0, hashIndex).trim();
	const section = trimmed.slice(hashIndex + 1).trim();
	return {
		rawPath,
		...(section.length > 0 ? { section } : {}),
	};
}

function splitAndValidateSegments(raw: string, allowEmpty: boolean): string[] {
	if (hasControlCharacter(raw)) {
		throw new Error("Invalid VFS path: control characters are not allowed.");
	}
	if (raw.includes("\\")) {
		throw new Error("Invalid VFS path: backslashes are not allowed; use forward slashes.");
	}
	if (raw.length > MEMORY_VFS_MAX_PATH_CHARS) {
		throw new Error(`Invalid VFS path: exceeds ${MEMORY_VFS_MAX_PATH_CHARS} characters.`);
	}
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed === "/") {
		if (allowEmpty) return [];
		throw new Error("Invalid VFS path: file path is required.");
	}
	if (trimmed.includes("//")) {
		throw new Error("Invalid VFS path: empty path segments are not allowed.");
	}
	const stripped = trimmed.replace(/^\/+|\/+$/gu, "");
	if (stripped.length === 0) {
		if (allowEmpty) return [];
		throw new Error("Invalid VFS path: file path is required.");
	}
	const segments = stripped.split("/");
	for (const segment of segments) {
		if (segment === "." || segment === "..") {
			throw new Error("Invalid VFS path: path traversal segments ('.' or '..') are prohibited.");
		}
		if (!VALID_SEGMENT_PATTERN.test(segment)) {
			throw new Error(`Invalid VFS path segment '${segment}'.`);
		}
	}
	if (segments.length > MEMORY_VFS_MAX_SEGMENTS + 2) {
		throw new Error(`Invalid VFS path: exceeds maximum depth of ${MEMORY_VFS_MAX_SEGMENTS}.`);
	}
	return segments;
}

export function parseVfsPrefixFilter(rawInput?: string): ResolvedVfsPrefixFilter {
	const raw = (rawInput ?? "/").trim();
	if (raw === "" || raw === "/") return { kind: "all" };
	const isAbsolute = raw.startsWith("/");
	const segments = splitAndValidateSegments(raw, true);
	if (segments.length === 0) return { kind: "all" };
	if (!isAbsolute) {
		return {
			kind: "mount",
			ownerSelector: "current_chat",
			prefix: segments.join("/"),
			scope: "conversation",
		};
	}
	const [root, second, ...rest] = segments;
	switch (root) {
		case "global": {
			return {
				kind: "mount",
				ownerSelector: "_",
				prefix: [second, ...rest].filter((s): s is string => s !== undefined).join("/"),
				scope: "global",
			};
		}
		case "persona": {
			return {
				kind: "mount",
				ownerSelector: "_",
				prefix: [second, ...rest].filter((s): s is string => s !== undefined).join("/"),
				scope: "persona",
			};
		}
		case "chat": {
			return {
				kind: "mount",
				ownerSelector: "current_chat",
				prefix: [second, ...rest].filter((s): s is string => s !== undefined).join("/"),
				scope: "conversation",
			};
		}
		case "users": {
			if (second === undefined) return { kind: "scope", scope: "user" };
			return {
				kind: "mount",
				ownerSelector: second,
				prefix: rest.join("/"),
				scope: "user",
			};
		}
		case "projects": {
			if (second === undefined) return { kind: "scope", scope: "project" };
			return {
				kind: "mount",
				ownerSelector: second,
				prefix: rest.join("/"),
				scope: "project",
			};
		}
		default: {
			throw new Error(
				`Unknown VFS mount root '/${root}'. Expected /chat, /users/<id>, /global, /persona, or /projects/<id>.`,
			);
		}
	}
}

export function formatMountPath(scope: MemoryVfsScope, ownerId: string, vfsPath: string): string {
	switch (scope) {
		case "global": {
			return `/global/${vfsPath}`;
		}
		case "persona": {
			return `/persona/${vfsPath}`;
		}
		case "conversation": {
			return `/chat/${vfsPath}`;
		}
		case "user": {
			return `/users/${ownerId}/${vfsPath}`;
		}
		case "project": {
			return `/projects/${ownerId}/${vfsPath}`;
		}
	}
}

export function resolveTargetFileMount(
	rawInput: string,
	chatOwnerId: string,
): ResolvedVfsFileTarget {
	const { rawPath } = parsePathWithFragment(rawInput);
	if (rawPath.endsWith("/")) {
		throw new Error("Invalid VFS file path: expected a Markdown (.md) file, not a directory.");
	}
	const filter = parseVfsPrefixFilter(rawPath);
	if (filter.kind !== "mount" || filter.prefix.length === 0) {
		throw new Error("Invalid VFS file path: expected a Markdown (.md) file inside a mount.");
	}
	const relSegments = filter.prefix.split("/");
	if (relSegments.length > MEMORY_VFS_MAX_SEGMENTS) {
		throw new Error(`Invalid VFS file path: exceeds maximum depth of ${MEMORY_VFS_MAX_SEGMENTS}.`);
	}
	const fileName = relSegments.at(-1) ?? "";
	if (!fileName.toLowerCase().endsWith(".md") || fileName.length <= 3) {
		throw new Error("Invalid VFS file path: file names must end with '.md'.");
	}
	const vfsPath = relSegments.join("/");
	const ownerId = filter.ownerSelector === "current_chat" ? chatOwnerId : filter.ownerSelector;
	return {
		mountPath: formatMountPath(filter.scope, ownerId, vfsPath),
		ownerId,
		scope: filter.scope,
		vfsPath,
	};
}

export function sanitizeSlugSegment(raw: string, fallback = "note"): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.normalize("NFKC")
		.replace(/[^\p{L}\p{N}._-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 56);
	return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}
