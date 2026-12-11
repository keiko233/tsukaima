import { describe, expect, test } from "bun:test";
import {
	adbConnectInputSchema,
	adbEndpointSchema,
	adbHostStatusSchema,
	adbPairInputSchema,
	adbPairingCodeSchema,
	parseAdbEndpointParts,
} from "./device-control-adb.ts";

describe("device-control-adb contracts", () => {
	test("validates IPv4, bracketed IPv6, and hostname host:port endpoints strictly", () => {
		expect(adbEndpointSchema.parse(" 192.168.1.50:37123 ")).toBe("192.168.1.50:37123");
		expect(adbEndpointSchema.parse("pixel-8.local:41567")).toBe("pixel-8.local:41567");
		expect(adbEndpointSchema.parse("[fe80::1%eth0]:5555")).toBe("[fe80::1%eth0]:5555");
		expect(parseAdbEndpointParts("127.0.0.1:05555")).toEqual({
			host: "127.0.0.1",
			normalized: "127.0.0.1:5555",
			port: 5555,
		});
	});

	test("rejects shell injection, leading flags, invalid ports, and malformed pairing codes", () => {
		for (const bad of [
			"-H 127.0.0.1:5555",
			"--help:5555",
			"192.168.1.1:0",
			"192.168.1.1:65536",
			"192.168.1.1:5555;id",
			"192.168.1.1:5555$(whoami)",
			"192.168.1.1",
			"999.999.999.999:invalid",
		]) {
			expect(adbEndpointSchema.safeParse(bad).success).toBe(false);
		}
		expect(adbPairingCodeSchema.parse(" 482910 ")).toBe("482910");
		expect(adbPairingCodeSchema.safeParse("12345").success).toBe(false);
		expect(adbPairingCodeSchema.safeParse("1234567").success).toBe(false);
		expect(adbPairingCodeSchema.safeParse("12ab56").success).toBe(false);
	});

	test("validates pair, connect, and host status payloads", () => {
		const pair = adbPairInputSchema.parse({
			connectEndpoint: "192.168.1.50:41567",
			endpoint: "192.168.1.50:37123",
			label: "Pixel 9 Pro",
			pairingCode: "904218",
		});
		expect(pair.remember).toBe(true);

		const connect = adbConnectInputSchema.parse({ endpoint: "127.0.0.1:16384" });
		expect(connect.remember).toBe(true);

		const status = adbHostStatusSchema.parse({
			adbVersion: "1.0.41 (35.0.2)",
			available: true,
			devices: [
				{ model: "Pixel 9 Pro", saved: true, serial: "192.168.1.50:41567", state: "device" },
			],
			enabled: true,
			keyDir: "/data/device-control/adb/.android",
			keyPersisted: true,
			mdnsAvailable: true,
			mdnsServices: [
				{
					endpoint: "192.168.1.50:37123",
					kind: "pairing",
					serviceName: "adb-wifi-pixel",
					serviceType: "_adb-tls-pairing._tcp.",
				},
			],
			savedEndpoints: [{ addedAtMs: 1_700_000_000_000, endpoint: "192.168.1.50:41567" }],
		});
		expect(status.devices[0]?.state).toBe("device");
	});
});
