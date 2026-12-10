import { describe, expect, test } from "bun:test";
import {
	envelopeSpeaker,
	formatEnvelopeLine,
	formatLocalClock,
	formatLocalDateTime,
	formatQuote,
} from "./turn-format.ts";

describe("turn-format: local date-time", () => {
	test("renders the configured zone name and actual UTC offset across midnight", () => {
		const at = Date.UTC(2026, 0, 1, 16, 30);
		expect(formatLocalDateTime(at, { includeZone: true, timeZone: "Asia/Taipei" })).toBe(
			"2026-01-02 00:30 Friday (Asia/Taipei, UTC+08:00)",
		);
		expect(formatLocalDateTime(at, { includeZone: false, timeZone: "Asia/Taipei" })).toBe(
			"2026-01-02 00:30 Friday",
		);
	});

	test("tracks DST offsets and cross-midnight dates in America/New_York", () => {
		expect(
			formatLocalDateTime(Date.UTC(2026, 2, 8, 6, 59), {
				includeZone: true,
				timeZone: "America/New_York",
			}),
		).toBe("2026-03-08 01:59 Sunday (America/New_York, UTC-05:00)");
		expect(
			formatLocalDateTime(Date.UTC(2026, 2, 8, 7, 0), {
				includeZone: true,
				timeZone: "America/New_York",
			}),
		).toBe("2026-03-08 03:00 Sunday (America/New_York, UTC-04:00)");
		expect(
			formatLocalDateTime(Date.UTC(2026, 0, 2, 4, 30), {
				includeZone: true,
				timeZone: "America/New_York",
			}),
		).toBe("2026-01-01 23:30 Thursday (America/New_York, UTC-05:00)");
	});

	test("keeps the legacy date-only format by default and appends zone info when requested", () => {
		expect(formatLocalDateTime(Date.UTC(2026, 0, 1, 12, 0), { timeZone: "UTC" })).toBe(
			"2026-01-01 12:00 Thursday",
		);
		expect(
			formatLocalDateTime(Date.UTC(2026, 0, 1, 12, 0), {
				includeZone: true,
				timeZone: "UTC",
			}),
		).toBe("2026-01-01 12:00 Thursday (UTC, UTC+00:00)");
	});

	test("formats durable HH:mm clocks in the configured zone", () => {
		const at = Date.UTC(2026, 0, 1, 16, 30);
		expect(formatLocalClock(at, { timeZone: "Asia/Taipei" })).toBe("00:30");
		const line = formatEnvelopeLine(
			{
				conversationKey: { kind: "private" },
				sender: { displayName: "Alice", id: "user-1" },
				source: { timestampMs: at },
			},
			"hello",
			{ timeZone: "Asia/Taipei" },
		);
		expect(line).toBe("[00:30] Alice: hello");
	});
});

describe("turn-format: speaker and quote formatting", () => {
	test("envelopeSpeaker formats name(id) in group chats when id differs from name", () => {
		expect(
			envelopeSpeaker({
				conversationKey: { kind: "group" },
				sender: { displayName: "Alice", id: "user-1", platformId: "10001" },
			}),
		).toBe("Alice(10001)");

		expect(
			envelopeSpeaker({
				conversationKey: { kind: "group" },
				sender: { displayName: "10001", id: "user-1", platformId: "10001" },
			}),
		).toBe("10001");

		expect(
			envelopeSpeaker({
				conversationKey: { kind: "group" },
				sender: { id: "user-1" },
			}),
		).toBe("user-1");

		expect(
			envelopeSpeaker({
				conversationKey: { kind: "group" },
				sender: { displayName: "Alice", id: "user-1" },
			}),
		).toBe("Alice(user-1)");
	});

	test("envelopeSpeaker formats name in non-group chats", () => {
		expect(
			envelopeSpeaker({
				conversationKey: { kind: "private" },
				sender: { displayName: "Alice", id: "user-1", platformId: "10001" },
			}),
		).toBe("Alice");
	});

	test("formatQuote includes unique id when both displayName and platformId are present", () => {
		expect(
			formatQuote({
				excerpt: "hello world",
				senderDisplayName: "Bob",
				senderPlatformId: "10002",
			}),
		).toBe('[reply to Bob(10002): "hello world"]');

		expect(
			formatQuote({
				excerpt: "hello world",
				senderDisplayName: "Bob",
				senderId: "user-bob",
			}),
		).toBe('[reply to Bob(user-bob): "hello world"]');
	});

	test("formatQuote formats correctly when id or name is missing or fromSelf", () => {
		expect(
			formatQuote({
				excerpt: "hello world",
				fromSelf: true,
				senderDisplayName: "Bob",
				senderPlatformId: "10002",
			}),
		).toBe('[reply to you: "hello world"]');

		expect(
			formatQuote({
				excerpt: "hello world",
				senderDisplayName: "Bob",
			}),
		).toBe('[reply to Bob: "hello world"]');

		expect(
			formatQuote({
				excerpt: "hello world",
				senderPlatformId: "10002",
			}),
		).toBe('[reply to 10002: "hello world"]');

		expect(
			formatQuote({
				excerpt: "hello world",
				senderDisplayName: "10002",
				senderPlatformId: "10002",
			}),
		).toBe('[reply to 10002: "hello world"]');
	});

	test("formatEnvelopeLine formats envelope header with quote and mention labels", () => {
		const line = formatEnvelopeLine(
			{
				conversationKey: { kind: "group" },
				mentions: [{ id: "10003", label: "Charlie" }],
				sender: { displayName: "Alice", id: "user-1", platformId: "10001" },
				source: { timestampMs: 1700000000000 },
				target: {
					quote: { excerpt: "hi", senderDisplayName: "Bob", senderPlatformId: "10002" },
				},
			},
			"hello @10003",
			{ timeZone: "UTC" },
		);
		expect(line).toContain("Alice(10001)");
		expect(line).toContain('[reply to Bob(10002): "hi"]');
		expect(line).toContain("hello @Charlie");
	});

	test("formatEnvelopeLine includes [msg:<id>] for external chats and omits it for webui/workspace", () => {
		const groupLine = formatEnvelopeLine(
			{
				conversationKey: { kind: "group" },
				sender: { displayName: "Alice", id: "user-1", platformId: "10001" },
				source: { messageId: "847821367", timestampMs: 1700000000000 },
			},
			"hi",
			{ timeZone: "UTC" },
		);
		expect(groupLine).toContain("Alice(10001) [msg:847821367]: hi");

		const webuiLine = formatEnvelopeLine(
			{
				conversationKey: { kind: "webui" },
				sender: { displayName: "Admin", id: "user-admin" },
				source: { messageId: "internal-1", timestampMs: 1700000000000 },
			},
			"hi",
			{ timeZone: "UTC" },
		);
		expect(webuiLine).not.toContain("[msg:");
	});
});
