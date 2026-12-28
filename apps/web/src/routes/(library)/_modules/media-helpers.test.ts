import { describe, expect, mock, test } from "bun:test";
import type { MediaDeleteOutput, MediaItemSummary } from "@tsukaima/contracts";

let mockLocale: "en" | "zh-cn" = "en";

mock.module("@/paraglide/runtime", () => ({
	getLocale: () => mockLocale,
}));

mock.module("@/paraglide/messages", () => ({
	m: {
		library_media_kind_audio: () => "Audio",
		library_media_kind_file: () => "File",
		library_media_kind_image: () => "Image",
		library_media_kind_sticker: () => "Sticker",
		library_media_kind_video: () => "Video",
		library_media_origin_avatar: () => "Avatar",
		library_media_origin_device_screenshot: () => "Screenshot",
		library_media_origin_generated: () => "Generated",
		library_media_origin_outbound_file: () => "Sent file",
		library_media_origin_received: () => "Received",
		library_media_origin_uploaded: () => "Uploaded",
		library_media_source_channel: () => "Channel",
		library_media_source_generated: () => "Generated",
		library_media_source_migration: () => "Legacy import",
		library_media_source_webui: () => "WebUI",
		library_media_today: () => "Today",
		library_media_yesterday: () => "Yesterday",
		library_sidebar_all_media: () => "All media",
		library_sidebar_favorites: () => "Favorites",
		library_sidebar_screenshots: () => "Device screenshots",
	},
}));

const {
	formatBytes,
	formatDayHeading,
	formatDurationCompact,
	groupMediaByDay,
	hasActiveMediaFilters,
	mediaContentUrl,
	mediaDisplayTitle,
	parseMediaSearch,
	partitionDeleteResults,
} = await import("./media-helpers");
const { formatTimestamp, formatDateTime } = await import("../../_modules/lib/format");

function makeItem(overrides: Partial<MediaItemSummary> = {}): MediaItemSummary {
	return {
		createdAt: "2026-12-28T06:00:00.000Z",
		durationMs: null,
		expiresAt: null,
		favorite: false,
		height: 100,
		id: "media-1",
		kind: "image",
		latestOrigin: null,
		mimeType: "image/png",
		originCount: 0,
		origins: [],
		sha256: "abc",
		sizeBytes: 1024,
		source: "generated",
		width: 100,
		...overrides,
	};
}

describe("media helpers", () => {
	test("parses valid URL search params and drops invalid ones (P-LB-10)", () => {
		expect(
			parseMediaSearch({
				conversationId: "  sess-1  ",
				favorite: "true",
				kind: "video",
				model: "gen-v1",
				origin: "device_screenshot",
				q: "  sunset  ",
				view: "list",
			}),
		).toEqual({
			conversationId: "sess-1",
			favorite: true,
			kind: "video",
			model: "gen-v1",
			origin: "device_screenshot",
			q: "sunset",
			view: "list",
		});

		expect(
			parseMediaSearch({
				favorite: "false",
				kind: "bogus",
				origin: "unknown",
				q: "   ",
				view: "invalid",
			}),
		).toEqual({});
	});

	test("formats bytes, duration, and media URLs", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
		expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe("1.50 GB");
		expect(formatDurationCompact(null)).toBeNull();
		expect(formatDurationCompact(14_200)).toBe("0:14");
		expect(formatDurationCompact(75_000)).toBe("1:15");
		expect(mediaContentUrl("a/b c")).toBe("/media/a%2Fb%20c");
	});

	test("truncates display title to 40 characters or falls back to kind label", () => {
		expect(mediaDisplayTitle(makeItem({ kind: "video", latestOrigin: null }))).toBe("Video");
		const longPrompt = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghij";
		expect(
			mediaDisplayTitle(
				makeItem({
					latestOrigin: {
						conversationId: null,
						createdAt: "2026-12-28T06:00:00.000Z",
						id: "orig-1",
						mediaId: "media-1",
						messageId: null,
						model: null,
						origin: "generated",
						parameters: null,
						prompt: longPrompt,
						provider: null,
						runId: null,
					},
				}),
			),
		).toBe(longPrompt.slice(0, 40));
	});

	test("groups items by day with Today / Yesterday headings", () => {
		const now = new Date(2026, 11, 28, 12, 0, 0);
		const todayIso = new Date(2026, 11, 28, 9, 0, 0).toISOString();
		const yesterdayIso = new Date(2026, 11, 27, 21, 0, 0).toISOString();
		expect(formatDayHeading(todayIso, now)).toBe("Today");
		expect(formatDayHeading(yesterdayIso, now)).toBe("Yesterday");

		const groups = groupMediaByDay(
			[
				makeItem({ createdAt: todayIso, id: "m1" }),
				makeItem({ createdAt: todayIso, id: "m2" }),
				makeItem({ createdAt: yesterdayIso, id: "m3" }),
			],
			now,
		);
		expect(groups.map((g) => [g.label, g.items.length])).toEqual([
			["Today", 2],
			["Yesterday", 1],
		]);
	});

	test("partitions batch delete results into messageRefs, otherRefs, failed, and notFound (P-LB-04)", () => {
		const output: MediaDeleteOutput = {
			deleted: 1,
			failed: 1,
			freedBytes: 2048,
			notFound: 1,
			referenced: 2,
			results: [
				{
					freedBytes: 2048,
					mediaId: "m-del",
					reason: null,
					referenceKind: null,
					status: "deleted",
				},
				{
					freedBytes: 0,
					mediaId: "m-msg",
					reason: "messages",
					referenceKind: "messages",
					status: "referenced",
				},
				{
					freedBytes: 0,
					mediaId: "m-sticker",
					reason: "sticker",
					referenceKind: "other",
					status: "referenced",
				},
				{
					freedBytes: 0,
					mediaId: "m-fail",
					reason: "disk error",
					referenceKind: null,
					status: "failed",
				},
				{
					freedBytes: 0,
					mediaId: "m-miss",
					reason: null,
					referenceKind: null,
					status: "not_found",
				},
			],
		};
		const partitioned = partitionDeleteResults(output);
		expect(partitioned.deletedCount).toBe(1);
		expect(partitioned.freedBytes).toBe(2048);
		expect(partitioned.messageRefs.map((r) => r.mediaId)).toEqual(["m-msg"]);
		expect(partitioned.otherRefs.map((r) => r.mediaId)).toEqual(["m-sticker"]);
		expect(partitioned.failed.map((r) => r.mediaId)).toEqual(["m-fail"]);
		expect(partitioned.notFound.map((r) => r.mediaId)).toEqual(["m-miss"]);
	});

	test("detects active filters properly", () => {
		expect(hasActiveMediaFilters({})).toBe(false);
		expect(hasActiveMediaFilters({ view: "list" })).toBe(false);
		expect(hasActiveMediaFilters({ favorite: true })).toBe(true);
		expect(hasActiveMediaFilters({ q: "cat" })).toBe(true);
	});

	test("formats timestamps per CP-04 following the active WebUI locale", () => {
		const now = new Date(2026, 11, 28, 12, 0, 0);
		const sameDay = new Date(2026, 11, 28, 8, 5, 0).toISOString();
		const yesterday = new Date(2026, 11, 27, 21, 0, 0).toISOString();
		const older = new Date(2026, 10, 3, 9, 30, 0).toISOString();

		mockLocale = "zh-cn";
		expect(formatTimestamp(sameDay, { now })).toBe("08:05");
		expect(formatTimestamp(yesterday, { now })).toBe("昨天");
		expect(formatTimestamp(older, { now })).toContain("11月3日");
		expect(formatDateTime(older)).not.toMatch(/AM|PM|Nov/u);

		mockLocale = "en";
		expect(formatTimestamp(sameDay, { now })).toBe("08:05");
		expect(formatTimestamp(yesterday, { now })).toBe("Yesterday");
		expect(formatTimestamp(older, { now })).toMatch(/Nov\s*3|3\s*Nov/u);
	});
});
