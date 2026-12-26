import { describe, expect, test } from "bun:test";
import {
	guardAdminHostExec,
	redactAdminHostOutput,
	redactCommandForAudit,
} from "../src/services/admin-host-guard.ts";

describe("admin_host guardrails", () => {
	test("blocks direct commands targeting internal SQLite databases", () => {
		expect(guardAdminHostExec("python3 -c \"sqlite3.connect('domain.sqlite')\"")).toContain(
			"internal SQLite",
		);
		expect(guardAdminHostExec("sqlite3 /data/durable.sqlite .tables")).toContain("internal SQLite");
		expect(guardAdminHostExec("ls -la /data/cache.sqlite-wal")).toContain("internal SQLite");
		expect(guardAdminHostExec("cat /data/plugins/sticker_meme.sqlite")).toContain(
			"internal SQLite",
		);
	});

	test("allows ordinary host tooling commands", () => {
		expect(guardAdminHostExec("ls -la /data/mcp")).toBeUndefined();
		expect(guardAdminHostExec("ffmpeg -version")).toBeUndefined();
		expect(guardAdminHostExec("uv tool install example-cli")).toBeUndefined();
	});

	test("redacts credential literals from output and audit text", () => {
		const fakeTelegram = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234";
		const fakeJson = JSON.stringify({
			accessToken: "synthetic-token-value",
			safePlaceholder: "env:MY_TOKEN",
			telegramBotToken: fakeTelegram,
		});
		const redacted = redactAdminHostOutput(fakeJson);
		expect(redacted).toContain('"accessToken":"[REDACTED]"');
		expect(redacted).toContain('"telegramBotToken":"[REDACTED]"');
		expect(redacted).toContain('"safePlaceholder":"env:MY_TOKEN"');
		expect(redacted).not.toContain("synthetic-token-value");
		expect(redacted).not.toContain(fakeTelegram);

		const fakeBearerHeader = ["Authorization:", "Bearer", "synthetic-bearer-123"].join(" ");
		expect(redactAdminHostOutput(fakeBearerHeader)).toBe("Authorization: Bearer [REDACTED]");
		expect(redactAdminHostOutput("key=sk-synthetic123456")).toBe("key=[REDACTED]");
		expect(redactCommandForAudit(`curl -H "x: ${fakeTelegram}"`)).not.toContain(fakeTelegram);
	});
});
