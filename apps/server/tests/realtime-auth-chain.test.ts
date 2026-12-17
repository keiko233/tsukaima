import { describe, expect, test } from "bun:test";
import {
	DEFAULT_REALTIME_CAPABILITIES,
	REALTIME_DENIED_CAPABILITIES,
	REALTIME_DENIED_TOOLS,
	deriveChildAuthChain,
} from "@tsukaima/core";
import {
	buildRootAuthChainFromCaller,
	defaultCapabilitiesForSurface,
} from "../src/services/auth-chain-factory.ts";

describe("realtime server auth chain", () => {
	test("default capabilities exclude shell, plugin, code, workspace, and admin access", () => {
		const capabilities = defaultCapabilitiesForSurface("realtime");
		expect(capabilities).toEqual(DEFAULT_REALTIME_CAPABILITIES);
		expect(capabilities).toEqual([
			"chat.reply",
			"memory.read",
			"device.observe",
			"device.act",
			"goal.create",
			"goal.control",
		]);
		for (const denied of REALTIME_DENIED_CAPABILITIES) {
			expect(capabilities).not.toContain(denied);
		}
	});

	test("buildRootAuthChainFromCaller cannot re-grant permanent realtime denials", () => {
		const chain = buildRootAuthChainFromCaller({
			rootConversationId: "conv_realtime_server_1",
			surface: "realtime",
			caller: { chatKind: "webui", isAdmin: true, senderPlatformId: "operator-6" },
			requestedCapabilities: [...REALTIME_DENIED_CAPABILITIES, ...DEFAULT_REALTIME_CAPABILITIES],
			deniedCapabilities: [],
			deniedTools: [],
		});

		expect(chain.surface).toBe("realtime");
		expect([...chain.effectiveCapabilities].toSorted()).toEqual(
			[...DEFAULT_REALTIME_CAPABILITIES].toSorted(),
		);
		for (const capability of REALTIME_DENIED_CAPABILITIES) {
			expect(chain.deniedCapabilities.has(capability)).toBe(true);
		}
		for (const tool of REALTIME_DENIED_TOOLS) {
			expect(chain.deniedTools.has(tool)).toBe(true);
		}

		const goalChild = deriveChildAuthChain(chain, {
			profileId: "goal",
			surface: "goal",
			retainAdmin: true,
			requestedCapabilities: ["device.observe", "device.act", "device.shell"],
		});
		expect(goalChild.effectiveCapabilities.has("device.shell")).toBe(false);
		expect(goalChild.effectiveCapabilities.has("device.observe")).toBe(true);
		expect(goalChild.deniedTools.has("device_exec")).toBe(true);
		expect(goalChild.deniedTools.has("device-control.exec")).toBe(true);
	});
});
