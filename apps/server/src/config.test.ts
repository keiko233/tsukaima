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
