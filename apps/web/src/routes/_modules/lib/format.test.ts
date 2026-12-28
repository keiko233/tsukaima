import { describe, expect, test } from "bun:test";
import { formatDateTime, formatTimestamp, joinList, previewText } from "./format";

describe("formatTimestamp (CP-04)", () => {
	const now = new Date("2026-12-28T15:30:00");

	test("formats today as 24-hour HH:mm", () => {
		const sameDay = new Date("2026-12-28T09:05:00").toISOString();
		expect(formatTimestamp(sameDay, { locale: "en", now })).toBe("09:05");
		expect(formatTimestamp(sameDay, { locale: "zh-cn", now })).toBe("09:05");
	});

	test("formats yesterday according to locale", () => {
		const yesterday = new Date("2026-12-27T20:15:00").toISOString();
		expect(formatTimestamp(yesterday, { locale: "en", now })).toBe("Yesterday");
		expect(formatTimestamp(yesterday, { locale: "zh-cn", now })).toBe("昨天");
	});

	test("formats dates 2-6 days ago as weekday in locale", () => {
		const twoDaysAgo = new Date("2026-12-26T18:22:00").toISOString();
		const enResult = formatTimestamp(twoDaysAgo, { locale: "en", now });
		const zhResult = formatTimestamp(twoDaysAgo, { locale: "zh-cn", now });
		expect(enResult).toBe("Sat");
		expect(zhResult).toContain("六");
	});

	test("formats dates 7+ days ago in same year as month and day", () => {
		const older = new Date("2026-12-03T10:00:00").toISOString();
		const enResult = formatTimestamp(older, { locale: "en", now });
		const zhResult = formatTimestamp(older, { locale: "zh-cn", now });
		expect(enResult).toContain("Dec");
		expect(enResult).toContain("3");
		expect(zhResult).toContain("12");
		expect(zhResult).toContain("3");
	});

	test("formats dates from another year with year included", () => {
		const lastYear = new Date("2025-11-12T10:00:00").toISOString();
		expect(formatTimestamp(lastYear, { locale: "en", now })).toContain("2025");
		expect(formatTimestamp(lastYear, { locale: "zh-cn", now })).toContain("2025");
	});

	test("returns invalid strings unchanged", () => {
		expect(formatTimestamp("not-a-date", { locale: "en", now })).toBe("not-a-date");
		expect(formatDateTime("not-a-date", { locale: "en" })).toBe("not-a-date");
	});
});

describe("joinList", () => {
	test("uses localized separator and skips blank items", () => {
		expect(joinList(["Camp chat", "Daily 08:00"], { locale: "zh-cn" })).toBe(
			"Camp chat，Daily 08:00",
		);
		expect(joinList(["Camp chat", "Daily 08:00"], { locale: "en" })).toBe("Camp chat, Daily 08:00");
		expect(joinList(["", "  ", null, undefined, "Daily 08:00"], { locale: "zh-cn" })).toBe(
			"Daily 08:00",
		);
		expect(joinList([], { locale: "en" })).toBe("");
	});
});

describe("previewText", () => {
	test("strips markdown tables and formatting for list previews", () => {
		expect(previewText("**Bold** | Col A | Col B |\n| --- | --- |\n| 1 | 2 |", "fallback")).toBe(
			"Bold Col A Col B 1 2",
		);
		expect(previewText("   ", "Empty")).toBe("Empty");
		expect(previewText("---", "Empty")).toBe("Empty");
	});
});
