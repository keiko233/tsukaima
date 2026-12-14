import { describe, expect, test } from "bun:test";
import { resolveRuntimeUrl, resolveRuntimeWsUrl } from "./runtime-url";

describe("resolveRuntimeUrl & resolveRuntimeWsUrl", () => {
	test("resolves API paths to same-origin absolute URLs", () => {
		expect(resolveRuntimeUrl("/rpc", "http://127.0.0.1:7421")).toBe("http://127.0.0.1:7421/rpc");
		expect(resolveRuntimeUrl("/events/stream", "https://tsukaima.example.com")).toBe(
			"https://tsukaima.example.com/events/stream",
		);
	});

	test("upgrades http/https origins to ws/wss for plugin WebSocket ingress paths", () => {
		expect(
			resolveRuntimeWsUrl("/ws/plugins/speech-generation/stream", "http://127.0.0.1:7420"),
		).toBe("ws://127.0.0.1:7420/ws/plugins/speech-generation/stream");
		expect(
			resolveRuntimeWsUrl("/ws/plugins/speech-generation/stream", "https://bot.example.com"),
		).toBe("wss://bot.example.com/ws/plugins/speech-generation/stream");
	});

	test("rejects a missing browser origin instead of returning a relative URL", () => {
		expect(() => resolveRuntimeUrl("/rpc", undefined)).toThrow("browser origin is unavailable");
		expect(() => resolveRuntimeWsUrl("/ws/plugins/speech-generation/stream", "")).toThrow(
			"browser origin is unavailable",
		);
	});
});
