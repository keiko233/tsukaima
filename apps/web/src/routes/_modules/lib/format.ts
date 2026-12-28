import { getLocale } from "@/paraglide/runtime";
import { markdownToPlainText } from "./markdown-plain";

function resolveIntlLocale(locale?: string): string | undefined {
	if (locale !== undefined) {
		return locale === "zh-cn" ? "zh-CN" : locale;
	}
	try {
		const active = getLocale();
		return active === "zh-cn" ? "zh-CN" : active;
	} catch {
		return undefined;
	}
}

function formatYesterday(locale: string | undefined): string {
	try {
		const raw = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day");
		if (raw.length === 0) return raw;
		return raw.charAt(0).toUpperCase() + raw.slice(1);
	} catch {
		return "Yesterday";
	}
}

/**
 * Formats a timestamp following CP-04:
 * today -> HH:mm, yesterday -> Yesterday/昨天, within 7 days -> weekday, else month+day (with year if different).
 */
export function formatTimestamp(
	value: string,
	options?: { readonly now?: Date; readonly locale?: string },
): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const locale = resolveIntlLocale(options?.locale);
	const now = options?.now ?? new Date();
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((todayStart - dateStart) / 86_400_000);

	if (dayDiff === 0) {
		return new Intl.DateTimeFormat(locale, {
			hour: "2-digit",
			hourCycle: "h23",
			minute: "2-digit",
		}).format(date);
	}
	if (dayDiff === 1) {
		return formatYesterday(locale);
	}
	if (dayDiff > 1 && dayDiff < 7) {
		return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
	}
	if (date.getFullYear() === now.getFullYear()) {
		return new Intl.DateTimeFormat(locale, {
			day: "numeric",
			month: "short",
		}).format(date);
	}
	return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}

export function formatDateTime(value: string, options?: { readonly locale?: string }): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const locale = resolveIntlLocale(options?.locale);
	return new Intl.DateTimeFormat(locale, {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(date);
}

export function previewText(value: string | null | undefined, fallback: string): string {
	if (value === null || value === undefined || value.trim().length === 0) return fallback;
	const plain = markdownToPlainText(value);
	return plain.length === 0 ? fallback : plain;
}

/**
 * Joins display items with a localized separator ("，" in zh locales, ", " otherwise),
 * skipping null/undefined/blank entries so rows never start or end with a dangling comma.
 */
export function joinList(
	items: readonly (string | null | undefined)[],
	options?: { readonly locale?: string },
): string {
	const filtered = items.map((item) => item?.trim() ?? "").filter((item) => item.length > 0);
	if (filtered.length === 0) return "";
	const locale = resolveIntlLocale(options?.locale);
	const separator = locale?.toLowerCase().startsWith("zh") ? "，" : ", ";
	return filtered.join(separator);
}
