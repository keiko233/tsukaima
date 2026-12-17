import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import {
	SKILL_DOCUMENT_MAX_BYTES,
	SKILL_RESOURCE_MAX_BYTES,
	skillNameSchema,
} from "@tsukaima/contracts";
import type { SkillCatalog } from "./catalog.ts";
import { parseSkillDocument, validateSkillFields } from "./frontmatter.ts";
import { isInside, normalizeRelative, readFileInside, resolveInside } from "./paths.ts";
import type { SkillUsageStore } from "./usage-store.ts";

const CATEGORY_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_CATEGORY_SEGMENTS = 2;

export interface AdminOutcome {
	readonly ok: boolean;
	readonly reason?: string;
	readonly summary?: Record<string, unknown>;
	readonly value?: unknown;
}

interface InstallFile {
	readonly content: string;
	readonly path: string;
}

interface InstallInput {
	readonly category?: string | undefined;
	readonly content: string;
	readonly files: readonly InstallFile[];
	readonly name: string;
	readonly overwrite: boolean;
}

type ParsedInstall =
	| { readonly ok: true; readonly value: InstallInput }
	| { readonly ok: false; readonly reason: string };

function recordInput(input: unknown): Record<string, unknown> {
	return typeof input === "object" && input !== null && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: {};
}

export function validateCategory(
	raw: unknown,
):
	| { readonly ok: true; readonly category: string | undefined }
	| { readonly ok: false; readonly reason: string } {
	if (raw === undefined || raw === null) return { ok: true, category: undefined };
	if (typeof raw !== "string") return { ok: false, reason: "invalid_category" };
	const trimmed = raw.trim().replace(/^\/+|\/+$/gu, "");
	if (trimmed.length === 0) return { ok: true, category: undefined };
	if (trimmed.includes("\\") || trimmed.includes("..")) {
		return { ok: false, reason: "invalid_category" };
	}
	const segments = trimmed.split("/");
	if (segments.length > MAX_CATEGORY_SEGMENTS) return { ok: false, reason: "invalid_category" };
	for (const segment of segments) {
		if (!CATEGORY_SEGMENT_PATTERN.test(segment)) return { ok: false, reason: "invalid_category" };
	}
	return { ok: true, category: segments.join("/") };
}

function parseInstallInput(raw: unknown): ParsedInstall {
	const input = recordInput(raw);
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!skillNameSchema.safeParse(name).success) return { ok: false, reason: "invalid_name" };
	if (typeof input.content !== "string") return { ok: false, reason: "invalid_content" };
	if (Buffer.byteLength(input.content, "utf8") > SKILL_DOCUMENT_MAX_BYTES) {
		return { ok: false, reason: "too_large" };
	}
	const category = validateCategory(input.category);
	if (!category.ok) return { ok: false, reason: category.reason };
	const files: InstallFile[] = [];
	if (input.files !== undefined) {
		if (!Array.isArray(input.files)) return { ok: false, reason: "invalid_files" };
		for (const entry of input.files) {
			const file = recordInput(entry);
			if (typeof file.path !== "string" || typeof file.content !== "string") {
				return { ok: false, reason: "invalid_files" };
			}
			if (Buffer.byteLength(file.content, "utf8") > SKILL_RESOURCE_MAX_BYTES) {
				return { ok: false, reason: "too_large" };
			}
			files.push({ content: file.content, path: file.path });
		}
	}
	return {
		ok: true,
		value: {
			...(category.category === undefined ? {} : { category: category.category }),
			content: input.content,
			files,
			name,
			overwrite: input.overwrite === true,
		},
	};
}

async function lstatOrUndefined(candidate: string) {
	try {
		return await fs.lstat(candidate);
	} catch (error) {
		const code =
			typeof error === "object" && error !== null && "code" in error
				? String((error as { readonly code?: unknown }).code)
				: undefined;
		if (code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Validates one bundled file below the canonical skill directory before anything is written.
 * Absolute paths, dot segments, traversal, symlinks, a second SKILL.md, and oversized bodies
 * are rejected by stable reason codes without echoing the requested path.
 */
async function validateBundledFile(
	rootReal: string,
	file: InstallFile,
): Promise<
	| { readonly ok: true; readonly relative: string; readonly target: string }
	| { readonly ok: false; readonly reason: string }
> {
	const normalized = normalizeRelative(file.path);
	if (!normalized.ok) return { ok: false, reason: normalized.reason };
	if (normalized.value.path === "SKILL.md") {
		return { ok: false, reason: "duplicate_skill_document" };
	}
	const segments = normalized.value.segments;
	const resolved = await resolveInside(rootReal, normalized.value.path);
	if (!resolved.ok && resolved.reason !== "not_found") {
		return { ok: false, reason: resolved.reason };
	}
	let current = rootReal;
	for (const [index, segment] of segments.entries()) {
		current = join(current, segment);
		const stats = await lstatOrUndefined(current);
		if (stats === undefined) continue;
		if (stats.isSymbolicLink()) return { ok: false, reason: "symlink" };
		const last = index === segments.length - 1;
		if (last && !stats.isFile()) return { ok: false, reason: "not_file" };
		if (!last && !stats.isDirectory()) return { ok: false, reason: "invalid_path" };
	}
	return { ok: true, relative: normalized.value.path, target: current };
}

export async function installSkill(
	catalog: SkillCatalog,
	input: Record<string, unknown>,
	usageStore?: SkillUsageStore,
): Promise<AdminOutcome> {
	const parsed = parseInstallInput(input);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const document = parseSkillDocument(parsed.value.content);
	if (!document.ok) return { ok: false, reason: "invalid_frontmatter" };
	const fields = validateSkillFields(document.document.frontmatter, parsed.value.name);
	if (fields.fields === undefined) return { ok: false, reason: "invalid_frontmatter" };
	if (fields.fields.name !== parsed.value.name) {
		return { ok: false, reason: "skill_name_mismatch" };
	}
	const root = catalog.config.paths[0];
	if (root === undefined) return { ok: false, reason: "no_skill_root_configured" };
	await fs.mkdir(root, { recursive: true });
	const rootReal = await fs.realpath(root);
	const parentDir =
		parsed.value.category === undefined ? rootReal : join(rootReal, parsed.value.category);
	const target = join(parentDir, parsed.value.name);
	if (!isInside(rootReal, target)) return { ok: false, reason: "skill_path_unsafe" };
	const existing = await lstatOrUndefined(target);
	if (existing !== undefined) {
		if (existing.isSymbolicLink()) return { ok: false, reason: "skill_path_unsafe" };
		if (!existing.isDirectory()) return { ok: false, reason: "skill_not_directory" };
		if (!parsed.value.overwrite) return { ok: false, reason: "skill_already_exists" };
	}
	const validated: { readonly content: string; readonly target: string }[] = [];
	const seen = new Set<string>();
	for (const file of parsed.value.files) {
		const checked = await validateBundledFile(target, file);
		if (!checked.ok) return { ok: false, reason: checked.reason };
		if (seen.has(checked.relative)) return { ok: false, reason: "duplicate_file_path" };
		seen.add(checked.relative);
		validated.push({ content: file.content, target: checked.target });
	}
	await fs.mkdir(target, { recursive: true });
	await fs.writeFile(join(target, "SKILL.md"), parsed.value.content, "utf8");
	for (const file of validated) {
		await fs.mkdir(dirname(file.target), { recursive: true });
		await fs.writeFile(file.target, file.content, "utf8");
	}
	await usageStore?.recordInstall(parsed.value.name, "agent");
	const snapshot = await catalog.rescan();
	const filesWritten = validated.length + 1;
	return {
		ok: true,
		summary: {
			...(parsed.value.category === undefined ? {} : { category: parsed.value.category }),
			filesWritten,
		},
		value: {
			...(parsed.value.category === undefined ? {} : { category: parsed.value.category }),
			filesWritten,
			installed: true,
			name: parsed.value.name,
			root,
			snapshot: {
				enabled: snapshot.skills.filter((skill) => skill.enabled).length,
				skills: snapshot.skills.length,
			},
		},
	};
}

/**
 * Targeted find-and-replace patch inside an existing skill's `SKILL.md` or bundled text file.
 * Validates the resulting document in memory before touching disk so malformed edits can never
 * corrupt an existing skill.
 */
export async function patchSkill(
	catalog: SkillCatalog,
	input: Record<string, unknown>,
	usageStore?: SkillUsageStore,
): Promise<AdminOutcome> {
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!skillNameSchema.safeParse(name).success) return { ok: false, reason: "invalid_name" };
	const oldString = typeof input.oldString === "string" ? input.oldString : "";
	const newString = typeof input.newString === "string" ? input.newString : undefined;
	if (oldString.length === 0 || newString === undefined) {
		return { ok: false, reason: "invalid_patch" };
	}
	if (oldString === newString) return { ok: false, reason: "no_change" };
	const replaceAll = input.replaceAll === true;
	const rawPath =
		typeof input.path === "string" && input.path.trim().length > 0 ? input.path.trim() : "SKILL.md";
	const normalized = normalizeRelative(rawPath);
	if (!normalized.ok) return { ok: false, reason: normalized.reason };
	const relativePath = normalized.value.path;
	const isSkillDocument = relativePath === "SKILL.md";

	const record = catalog.findAny(name);
	if (record === undefined) return { ok: false, reason: "skill_not_found" };
	const maxBytes = isSkillDocument ? SKILL_DOCUMENT_MAX_BYTES : SKILL_RESOURCE_MAX_BYTES;
	const current = await readFileInside(record.directory, relativePath, maxBytes);
	if (!current.ok) return { ok: false, reason: current.reason };

	const firstIndex = current.value.text.indexOf(oldString);
	if (firstIndex < 0) return { ok: false, reason: "old_string_not_found" };
	let replacements = 1;
	let updated: string;
	if (replaceAll) {
		const parts = current.value.text.split(oldString);
		replacements = parts.length - 1;
		updated = parts.join(newString);
	} else {
		if (current.value.text.indexOf(oldString, firstIndex + oldString.length) >= 0) {
			return { ok: false, reason: "old_string_not_unique" };
		}
		updated =
			current.value.text.slice(0, firstIndex) +
			newString +
			current.value.text.slice(firstIndex + oldString.length);
	}
	if (Buffer.byteLength(updated, "utf8") > maxBytes) {
		return { ok: false, reason: "too_large" };
	}
	if (updated.includes("\0")) return { ok: false, reason: "not_text" };

	if (isSkillDocument) {
		const parsed = parseSkillDocument(updated);
		if (!parsed.ok) return { ok: false, reason: "invalid_frontmatter" };
		const fields = validateSkillFields(parsed.document.frontmatter, record.name);
		if (fields.fields === undefined) return { ok: false, reason: "invalid_frontmatter" };
		if (fields.fields.name !== record.name) return { ok: false, reason: "skill_name_mismatch" };
	}

	const resolved = await resolveInside(record.directory, relativePath);
	if (!resolved.ok) return { ok: false, reason: resolved.reason };
	const stats = await lstatOrUndefined(resolved.value.real);
	if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) {
		return { ok: false, reason: "skill_path_unsafe" };
	}

	await fs.writeFile(resolved.value.real, updated, "utf8");
	await usageStore?.recordPatch(record.name);
	const snapshot = await catalog.rescan();
	return {
		ok: true,
		summary: { path: relativePath, replacements },
		value: {
			name: record.name,
			patched: true,
			path: relativePath,
			replacements,
			snapshot: {
				enabled: snapshot.skills.filter((skill) => skill.enabled).length,
				skills: snapshot.skills.length,
			},
		},
	};
}

export async function removeSkill(
	catalog: SkillCatalog,
	input: Record<string, unknown>,
	usageStore?: SkillUsageStore,
): Promise<AdminOutcome> {
	const name = typeof input.name === "string" ? input.name.trim() : "";
	if (!skillNameSchema.safeParse(name).success) {
		return { ok: false, reason: "invalid_name" };
	}
	const record = catalog.findAny(name);
	for (const root of catalog.config.paths) {
		let rootReal: string;
		try {
			rootReal = await fs.realpath(root);
		} catch {
			continue;
		}
		const target = record?.directory ?? join(rootReal, name);
		const stats = await lstatOrUndefined(target);
		if (stats === undefined) continue;
		if (stats.isSymbolicLink()) return { ok: false, reason: "skill_path_unsafe" };
		if (!stats.isDirectory()) continue;
		const targetReal = await fs.realpath(target);
		if (!isInside(rootReal, targetReal)) {
			return { ok: false, reason: "skill_path_unsafe" };
		}
		await fs.rm(targetReal, { force: false, recursive: true });
		await usageStore?.recordRemove(name);
		await catalog.rescan();
		return { ok: true, summary: { removed: true }, value: { name, removed: true } };
	}
	return { ok: false, reason: "skill_not_found" };
}
