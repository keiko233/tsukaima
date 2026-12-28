import { getLocale } from "@/paraglide/runtime";

function activeIntlLocale(): string {
	return getLocale() === "zh-cn" ? "zh-CN" : "en";
}

export function formatTimestamp(value: string, now: Date = new Date()): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const locale = activeIntlLocale();
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((todayStart - dateStart) / 86_400_000);

	if (dayDiff === 0) {
		return new Intl.DateTimeFormat(locale, {
			hour: "2-digit",
			hour12: false,
			minute: "2-digit",
		}).format(date);
	}
	if (dayDiff === 1) {
		return locale === "zh-CN" ? "昨天" : "Yesterday";
	}
	if (dayDiff > 1 && dayDiff < 7) {
		return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(date);
	}
	if (date.getFullYear() === now.getFullYear()) {
		return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date);
	}
	return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}

export function formatDateTime(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return new Intl.DateTimeFormat(activeIntlLocale(), {
		dateStyle: "medium",
		hour12: false,
		timeStyle: "short",
	}).format(date);
}

export function previewText(value: string | null | undefined, fallback: string): string {
	if (value === null || value === undefined || value.trim().length === 0) return fallback;
	return value.replace(/\s+/g, " ").trim();
}
