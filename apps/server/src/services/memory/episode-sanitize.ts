import { createHash } from "node:crypto";

export const MAX_EPISODE_PAYLOAD_BYTES = 64 * 1024;
export const MAX_EPISODE_READ_CHARS = 12_000;

const FTS5_RESERVED_KEYWORDS = new Set(["and", "or", "not", "near"]);
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
	new RegExp(
		"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
		"gu",
	),
	new RegExp("\\bBearer\\s+[A-Za-z0-9._~+/=-]{12,}", "giu"),
	new RegExp(`\\b(?:${["s", "k"].join("")}|rk)-[A-Za-z0-9_-]{16,}\\b`, "gu"),
	new RegExp(`\\b${["g", "h"].join("")}[pousr]_[A-Za-z0-9]{20,}\\b`, "gu"),
	new RegExp(`\\b${["github", "pat"].join("_")}_[A-Za-z0-9_]{24,}\\b`, "gu"),
	new RegExp(`\\b${["AI", "za"].join("")}[0-9A-Za-z_-]{30,}\\b`, "gu"),
	new RegExp(`\\b${["AK", "IA"].join("")}[0-9A-Z]{16}\\b`, "gu"),
	new RegExp("\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b", "gu"),
	new RegExp("([a-z][a-z0-9+.-]*:\\/\\/[^\\s:@/]+:)([^\\s@/]+)(@)", "giu"),
	new RegExp(
		"\\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|authorization)\\s*([:=])\\s*(['\"]?)([^\\s,'\"&;]{8,})\\3",
		"giu",
	),
];

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Redact high-confidence credentials, tokens, private keys, JWTs, and connection-string
 * passwords before persisting raw episode payloads to SQLite L2 storage.
 */
export function redactEpisodeSecrets(raw: string): string {
	if (raw.length === 0) return raw;
	let out = raw;
	out = out.replace(CREDENTIAL_PATTERNS[0]!, "[REDACTED_PRIVATE_KEY]");
	out = out.replace(CREDENTIAL_PATTERNS[1]!, "Bearer [REDACTED]");
	for (let i = 2; i <= 7; i += 1) {
		out = out.replace(CREDENTIAL_PATTERNS[i]!, "[REDACTED_TOKEN]");
	}
	out = out.replace(CREDENTIAL_PATTERNS[8]!, "$1[REDACTED]$3");
	out = out.replace(CREDENTIAL_PATTERNS[9]!, "$1$2$3[REDACTED]$3");
	return out;
}

/**
 * Truncate UTF-8 text cleanly at a byte ceiling without splitting multi-byte code points.
 */
export function truncateEpisodeUtf8(
	text: string,
	maxBytes: number = MAX_EPISODE_PAYLOAD_BYTES,
): { readonly contentText: string; readonly truncated: boolean } {
	const byteLen = Buffer.byteLength(text, "utf8");
	if (byteLen <= maxBytes) {
		return { contentText: text, truncated: false };
	}
	const buf = Buffer.from(text, "utf8");
	let end = Math.max(0, maxBytes);
	while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
		end -= 1;
	}
	return {
		contentText: buf.subarray(0, end).toString("utf8"),
		truncated: true,
	};
}

/**
 * Sanitize user or model search queries into safe FTS5 literal terms, stripping syntax
 * operators (`"`, `*`, `^`, `:`, `(`, `)`, `-`, `+`, `NEAR`, `AND`, `OR`, `NOT`) and punctuation.
 */
export function sanitizeFts5Terms(rawQuery: string): string[] {
	const cleaned = rawQuery
		.replace(/["'`*^:()[\]{}<>~|!@#$%&=+\\/?.,;，。！？；：、“”‘’（）【】《》、—…-]+/gu, " ")
		.trim();
	if (cleaned.length === 0) return [];
	const seen = new Set<string>();
	const terms: string[] = [];
	for (const part of cleaned.split(/\s+/u)) {
		const token = part.trim();
		if (token.length === 0) continue;
		if (FTS5_RESERVED_KEYWORDS.has(token.toLowerCase())) continue;
		const key = token.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		terms.push(token);
		if (terms.length >= 12) break;
	}
	return terms;
}

export function buildTrigramFtsQuery(rawQuery: string): {
	readonly ftsQuery: string | undefined;
	readonly shortTerms: readonly string[];
} {
	const terms = sanitizeFts5Terms(rawQuery);
	const trigramTerms: string[] = [];
	const shortTerms: string[] = [];
	for (const term of terms) {
		const codePoints = [...term];
		if (codePoints.length >= 3) {
			trigramTerms.push(`"${term.replaceAll('"', '""')}"`);
		} else if (codePoints.length > 0) {
			shortTerms.push(term);
		}
	}
	return {
		ftsQuery: trigramTerms.length > 0 ? trigramTerms.join(" OR ") : undefined,
		shortTerms,
	};
}

export function buildPorterFtsQuery(rawQuery: string): string | undefined {
	const terms = sanitizeFts5Terms(rawQuery).filter((term) => !CJK_CHAR_RE.test(term));
	if (terms.length === 0) return undefined;
	return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

function collectTextParts(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) {
		return content === undefined || content === null ? "" : JSON.stringify(content);
	}
	const chunks: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			chunks.push(part);
			continue;
		}
		if (typeof part !== "object" || part === null) continue;
		const rec = part as Record<string, unknown>;
		if (typeof rec.text === "string") {
			chunks.push(rec.text);
		} else if (typeof rec.content === "string") {
			chunks.push(rec.content);
		} else if (rec.output !== undefined) {
			chunks.push(typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output));
		}
	}
	return chunks.join("\n").trim();
}

export interface ExtractedEpisodePayload {
	readonly occurredAt?: string | undefined;
	readonly roleSummary: string;
	readonly text: string;
	readonly toolName: string | null;
}

/**
 * Extract searchable text, role summary, and tool name from a serialized `harness_log_entries`
 * JSON record. Skips empty or internal-only bookkeeping entries.
 */
export function extractEpisodeRecordPayload(recordJson: string): ExtractedEpisodePayload | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(recordJson);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const root = parsed as Record<string, unknown>;
	const candidate =
		typeof root.message === "object" && root.message !== null && !Array.isArray(root.message)
			? (root.message as Record<string, unknown>)
			: typeof root.payload === "object" && root.payload !== null && !Array.isArray(root.payload)
				? (root.payload as Record<string, unknown>)
				: root;

	const role =
		typeof candidate.role === "string"
			? candidate.role
			: typeof root.kind === "string"
				? root.kind
				: "entry";
	const toolName =
		typeof candidate.toolName === "string"
			? candidate.toolName
			: typeof candidate.name === "string" && role === "tool"
				? candidate.name
				: typeof root.toolName === "string"
					? root.toolName
					: null;
	const rawText = collectTextParts(
		candidate.content ?? candidate.text ?? candidate.result ?? root.content ?? root.text,
	).trim();
	if (rawText.length === 0) return null;

	const tsRaw = root.timestamp ?? root.createdAt ?? candidate.timestamp;
	const occurredAt =
		typeof tsRaw === "number" && Number.isFinite(tsRaw)
			? new Date(tsRaw).toISOString()
			: typeof tsRaw === "string" && tsRaw.trim().length > 0
				? tsRaw.trim()
				: undefined;
	const roleSummary = toolName !== null ? `${role}:${toolName}` : role;
	return {
		...(occurredAt === undefined ? {} : { occurredAt }),
		roleSummary,
		text: rawText,
		toolName,
	};
}
