import { randomUUID } from "node:crypto";
import type { MediaOriginKind, MediaOriginRecord } from "@tsukaima/contracts";
import { mediaOrigins, type TsukaimaDatabase } from "@tsukaima/db";

export interface MediaOriginInput {
	readonly conversationId?: string | undefined;
	readonly createdAt?: string | undefined;
	readonly messageId?: string | undefined;
	readonly model?: string | undefined;
	readonly origin: MediaOriginKind;
	readonly parameters?: Readonly<Record<string, unknown>> | undefined;
	readonly prompt?: string | undefined;
	readonly provider?: string | undefined;
	readonly runId?: string | undefined;
}

const SENSITIVE_KEY_PATTERN =
	/(?:^|[_-])(?:api[_-]?key|auth|authorization|cookie|credential|password|presign|secret|sig|signature|signed[_-]?url|source[_-]?url|token)(?:$|[_-])/iu;
const URL_WITH_QUERY_PATTERN = /^https?:\/\/[^\s]*\?/iu;
const MAX_PARAMETER_DEPTH = 3;
const MAX_PARAMETER_KEYS = 32;
const MAX_STRING_LENGTH = 2_000;
const MAX_PROMPT_LENGTH = 8_000;

function trimOptional(value: string | undefined, maxLength = 512): string | null {
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function sanitizeValue(value: unknown, depth: number): unknown {
	if (value === null || typeof value === "boolean" || typeof value === "number") {
		return typeof value === "number" && !Number.isFinite(value) ? undefined : value;
	}
	if (typeof value === "string") {
		if (URL_WITH_QUERY_PATTERN.test(value)) return undefined;
		return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
	}
	if (depth >= MAX_PARAMETER_DEPTH) return undefined;
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value.slice(0, 16)) {
			const clean = sanitizeValue(item, depth + 1);
			if (clean !== undefined) out.push(clean);
		}
		return out;
	}
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		let count = 0;
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (count >= MAX_PARAMETER_KEYS) break;
			if (SENSITIVE_KEY_PATTERN.test(key)) continue;
			const clean = sanitizeValue(entry, depth + 1);
			if (clean !== undefined) {
				out[key] = clean;
				count += 1;
			}
		}
		return Object.keys(out).length > 0 ? out : undefined;
	}
	return undefined;
}

/**
 * Strip secret-bearing keys, credentials, and signed URLs from origin parameters before
 * persistence. Only bounded JSON primitives and shallow structures survive.
 */
export function sanitizeOriginParameters(
	parameters: Readonly<Record<string, unknown>> | undefined,
): string | null {
	if (parameters === undefined) return null;
	const cleaned = sanitizeValue(parameters, 0);
	if (cleaned === undefined || typeof cleaned !== "object" || cleaned === null) return null;
	return JSON.stringify(cleaned);
}

export async function insertMediaOrigin(
	database: TsukaimaDatabase,
	mediaId: string,
	input: MediaOriginInput,
): Promise<void> {
	const prompt = trimOptional(input.prompt, MAX_PROMPT_LENGTH);
	await database.insert(mediaOrigins).values({
		conversationId: trimOptional(input.conversationId),
		createdAt: input.createdAt ?? new Date().toISOString(),
		id: randomUUID(),
		mediaId,
		messageId: trimOptional(input.messageId),
		model: trimOptional(input.model),
		origin: input.origin,
		parametersJson: sanitizeOriginParameters(input.parameters),
		prompt,
		provider: trimOptional(input.provider),
		runId: trimOptional(input.runId),
	});
}

export function toMediaOriginRecord(row: typeof mediaOrigins.$inferSelect): MediaOriginRecord {
	let parameters: Record<string, unknown> | null = null;
	if (row.parametersJson !== null) {
		try {
			const parsed = JSON.parse(row.parametersJson) as unknown;
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				parameters = parsed as Record<string, unknown>;
			}
		} catch {
			parameters = null;
		}
	}
	return {
		conversationId: row.conversationId,
		createdAt: row.createdAt,
		id: row.id,
		mediaId: row.mediaId,
		messageId: row.messageId,
		model: row.model,
		origin: row.origin,
		parameters,
		prompt: row.prompt,
		provider: row.provider,
		runId: row.runId,
	};
}
