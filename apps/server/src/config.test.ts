import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";
import { isValidTimeZone } from "./services/schedule-time.ts";

describe("config: time zone", () => {
	test("defaults to the detected process zone or UTC", () => {
		const config = loadConfig({});
		const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
		const expected = typeof detected === "string" && isValidTimeZone(detected) ? detected : "UTC";
		expect(config.timeZone).toBe(expected);
	});

	test("accepts an env-configured IANA zone", () => {
		expect(loadConfig({ TSUKAIMA_TIME_ZONE: "Asia/Taipei" }).timeZone).toBe("Asia/Taipei");
	});

	test("rejects an invalid zone instead of silently falling back", () => {
		expect(() => loadConfig({ TSUKAIMA_TIME_ZONE: "Not/AZone" })).toThrow(
			"TSUKAIMA_TIME_ZONE must be a valid IANA time zone",
		);
	});
});

describe("config: harness history retention", () => {
	test("defaults retention timing to undefined so the service defaults apply", () => {
		const config = loadConfig({});
		expect(config.harnessHistoryRetentionIntervalMs).toBeUndefined();
		expect(config.harnessHistoryRetentionInitialDelayMs).toBeUndefined();
	});

	test("accepts zero to disable and rejects negative values", () => {
		expect(
			loadConfig({
				TSUKAIMA_HARNESS_HISTORY_RETENTION_INITIAL_DELAY_MS: "0",
				TSUKAIMA_HARNESS_HISTORY_RETENTION_INTERVAL_MS: "0",
			}),
		).toMatchObject({
			harnessHistoryRetentionInitialDelayMs: 0,
			harnessHistoryRetentionIntervalMs: 0,
		});
		expect(() => loadConfig({ TSUKAIMA_HARNESS_HISTORY_RETENTION_INTERVAL_MS: "-1" })).toThrow(
			"TSUKAIMA_HARNESS_HISTORY_RETENTION_INTERVAL_MS must be a non-negative integer",
		);
	});
});
