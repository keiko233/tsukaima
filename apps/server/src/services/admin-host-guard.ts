const INTERNAL_SQLITE_PATTERN =
	/\b(?:domain|durable|cache)\.sqlite(?:-(?:wal|shm|journal))?\b|(?:^|[\s"'/])plugins\/[A-Za-z0-9_.-]+\.sqlite(?:-(?:wal|shm|journal))?\b/iu;

const SECRET_JSON_FIELD_PATTERN =
	/("(?:access[_-]?token|refresh[_-]?token|bot[_-]?token|telegram[_-]?bot[_-]?token|api[_-]?key|client[_-]?secret|secret|password|passwd|authorization)"\s*:\s*")([^"\r\n]{6,})(")/giu;

const SECRET_KV_PATTERN =
	/\b(token|secret|password|passwd|api[_-]?key|authorization)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;"']+)/giu;

const BEARER_PATTERN = /\bBearer\s+[^\s"']+/giu;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/gu;
const TELEGRAM_TOKEN_PATTERN = /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/gu;

/**
 * Defense-in-depth guardrail against accidental reads of Tsukaima's internal SQLite databases
 * (which contain plaintext plugin credentials and session state) via `admin_host(action=exec)`.
 * This is not a hostile-code sandbox; OS isolation remains required for untrusted execution.
 */
export function guardAdminHostExec(command: string): string | undefined {
	if (INTERNAL_SQLITE_PATTERN.test(command)) {
		return "Blocked: direct access to Tsukaima internal SQLite databases is forbidden in admin_host. Use domain tools (e.g. onebot-napcat_listMembers, history_search, memory_recall, admin_config) instead.";
	}
	return undefined;
}

/** Redact credential-shaped strings from command text recorded in audit logs. */
export function redactCommandForAudit(text: string): string {
	return text
		.replace(BEARER_PATTERN, "Bearer [REDACTED]")
		.replace(SECRET_KV_PATTERN, "$1$2[REDACTED]")
		.replace(SK_KEY_PATTERN, "[REDACTED]")
		.replace(TELEGRAM_TOKEN_PATTERN, "[REDACTED]")
		.slice(0, 240);
}

/** Redact obvious credential literals before tool output enters the LLM transcript. */
export function redactAdminHostOutput(text: string): string {
	if (text.length === 0) return text;
	return text
		.replace(BEARER_PATTERN, "Bearer [REDACTED]")
		.replace(TELEGRAM_TOKEN_PATTERN, "[REDACTED]")
		.replace(SK_KEY_PATTERN, "[REDACTED]")
		.replace(SECRET_JSON_FIELD_PATTERN, (match, prefix: string, value: string, suffix: string) => {
			if (value === "[REDACTED]" || value.startsWith("env:") || value.startsWith("secret:")) {
				return match;
			}
			return `${prefix}[REDACTED]${suffix}`;
		});
}
