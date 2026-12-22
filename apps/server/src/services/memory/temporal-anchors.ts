import { isValidTimeZone, localParts } from "../schedule-time.ts";

const DAY_MS = 86_400_000;

function formatYmd(year: number, month: number, day: number): string {
	const y = String(year).padStart(4, "0");
	const m = String(month).padStart(2, "0");
	const d = String(day).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

function resolveAnchorYmd(referenceDate: Date, offsetDays: number, timeZone?: string): string {
	const targetMs = referenceDate.getTime() + offsetDays * DAY_MS;
	if (timeZone !== undefined && isValidTimeZone(timeZone)) {
		const parts = localParts(targetMs, timeZone);
		return formatYmd(parts.year, parts.month, parts.day);
	}
	const utc = new Date(targetMs);
	return formatYmd(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
}

const RELATIVE_DAY_RULES: readonly [RegExp, number][] = [
	[/\bday before yesterday\b(?![\s]*\(\d{4}-\d{2}-\d{2}\))/giu, -2],
	[/\bday after tomorrow\b(?![\s]*\(\d{4}-\d{2}-\d{2}\))/giu, 2],
	[/\byesterday\b(?![\s]*\(\d{4}-\d{2}-\d{2}\))/giu, -1],
	[/\btoday\b(?![\s]*\(\d{4}-\d{2}-\d{2}\))/giu, 0],
	[/\btomorrow\b(?![\s]*\(\d{4}-\d{2}-\d{2}\))/giu, 1],
	[/前天(?![\s]*[（(]\d{4}-\d{2}-\d{2}[)）])/gu, -2],
	[/昨天(?![\s]*[（(]\d{4}-\d{2}-\d{2}[)）])/gu, -1],
	[/今天(?![\s]*[（(]\d{4}-\d{2}-\d{2}[)）])/gu, 0],
	[/明天(?![\s]*[（(]\d{4}-\d{2}-\d{2}[)）])/gu, 1],
	[/后天(?![\s]*[（(]\d{4}-\d{2}-\d{2}[)）])/gu, 2],
];

/**
 * Annotate relative day references ("tomorrow", "昨天", "明天", etc.) with explicit ISO-8601
 * calendar dates (`YYYY-MM-DD`) anchored to `referenceDate` so consolidated facts remain
 * unambiguous weeks later. Existing `(YYYY-MM-DD)` annotations are never duplicated.
 */
export function normalizeRelativeTemporalAnchors(
	text: string,
	referenceDate: Date,
	timeZone?: string,
): string {
	if (text.trim().length === 0 || Number.isNaN(referenceDate.getTime())) return text;
	let out = text;
	for (const [pattern, offsetDays] of RELATIVE_DAY_RULES) {
		const ymd = resolveAnchorYmd(referenceDate, offsetDays, timeZone);
		out = out.replace(pattern, (matched) => `${matched} (${ymd})`);
	}
	return out;
}

/** Normalize an optional ISO-8601 timestamp or calendar date string, throwing on invalid input. */
export function normalizeOptionalIsoTimestamp(
	raw: string | null | undefined,
	fieldName: string,
): string | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	const parsed = Date.parse(trimmed);
	if (!Number.isFinite(parsed)) {
		throw new Error(`Invalid ISO-8601 timestamp for ${fieldName}: '${raw}'.`);
	}
	return new Date(parsed).toISOString();
}
