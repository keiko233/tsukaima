import { describe, expect, test } from "bun:test";
import type { ModelPolicy } from "@tsukaima/core";
import type { PluginModelInfo } from "@tsukaima/sdk";
import { ModelRoleResolver } from "../src/services/model-role-routing.ts";

function model(id: string, providerId: string, capabilities: readonly string[]): PluginModelInfo {
	return { capabilities, id, providerId };
}

const CATALOG: readonly PluginModelInfo[] = [
	model("fast-chat", "provider-a", ["basic-chat", "chat.sidechat", "decision.choice"]),
	model("slow-chat", "provider-a", ["basic-chat"]),
	model("embed-1", "provider-a", ["embedding"]),
	model("embed-2", "provider-b", ["embedding"]),
	model("gemini-decision-1", "gemini-decision", ["decision.choice"]),
	model("vision-fast", "provider-a", ["vision", "decision.fast"]),
];

function resolver(options: {
	readonly policies?: readonly ModelPolicy[];
	readonly runtimeModelIds?: Partial<Record<string, string>>;
	readonly active?: { modelId: string; providerId: string };
}) {
	return new ModelRoleResolver({
		catalog: {
			active: () => options.active,
			all: async () => CATALOG,
			eligible: async (capability) =>
				CATALOG.filter((entry) => entry.capabilities.includes(capability)),
		},
		policies: () => options.policies ?? [],
		...(options.runtimeModelIds === undefined
			? {}
			: { runtimeModelIds: async () => options.runtimeModelIds ?? {} }),
	});
}

describe("model role routing", () => {
	test("prefers a configured policy primary over the catalog order", async () => {
		const resolved = await resolver({
			policies: [
				{
					capability: "embedding",
					primary: { modelId: "embed-2", providerId: "provider-b" },
				},
			],
		}).resolve("embedding");
		expect(resolved).toEqual({
			source: "policy",
			target: { modelId: "embed-2", providerId: "provider-b" },
		});
	});

	test("walks policy fallbacks when the primary is not offered", async () => {
		const resolved = await resolver({
			policies: [
				{
					capability: "embedding",
					fallbacks: [{ modelId: "embed-2", providerId: "provider-b" }],
					primary: { modelId: "missing", providerId: "provider-a" },
				},
			],
		}).resolve("embedding");
		expect(resolved).toEqual({
			source: "policy-fallback",
			target: { modelId: "embed-2", providerId: "provider-b" },
		});
	});

	test("falls back to the first catalog match when no policy exists", async () => {
		const resolved = await resolver({}).resolve("embedding");
		expect(resolved).toEqual({
			source: "catalog",
			target: { modelId: "embed-1", providerId: "provider-a" },
		});
	});

	test("honors a bare runtime setting id and a provider-qualified id", async () => {
		const bare = await resolver({ runtimeModelIds: { "chat.sidechat": "fast-chat" } }).resolve(
			"chat.sidechat",
		);
		expect(bare).toEqual({
			source: "runtime-setting",
			target: { modelId: "fast-chat", providerId: "provider-a" },
		});
		const qualified = await resolver({
			runtimeModelIds: { embedding: "provider-b:embed-2" },
		}).resolve("embedding");
		expect(qualified?.target).toEqual({ modelId: "embed-2", providerId: "provider-b" });
	});

	test("a bare runtime id the role does not offer falls through instead of hijacking", async () => {
		// `slow-chat` never advertised `chat.sidechat`, so the setting must not route there.
		const resolved = await resolver({
			runtimeModelIds: { "chat.sidechat": "slow-chat" },
		}).resolve("chat.sidechat");
		expect(resolved?.source).toBe("catalog");
		expect(resolved?.target.modelId).toBe("fast-chat");
	});

	test("resolves native decision backends without guessing a provider", async () => {
		const resolved = await resolver({}).resolve("decision.choice", "gemini-decision-1");
		expect(resolved).toEqual({
			source: "native",
			target: { modelId: "gemini-decision-1", providerId: "gemini-decision" },
		});
	});

	test("routes decision.fast through policies and the capability catalog", async () => {
		const resolved = await resolver({
			policies: [
				{
					capability: "decision.fast",
					primary: { modelId: "vision-fast", providerId: "provider-a" },
				},
			],
		}).resolve("decision.fast");
		expect(resolved).toEqual({
			source: "policy",
			target: { modelId: "vision-fast", providerId: "provider-a" },
		});
	});

	test("does not honor the legacy bare-id runtime setting for decision.fast", async () => {
		const resolved = await resolver({
			runtimeModelIds: { "decision.fast": "fast-chat" },
		}).resolve("decision.fast");
		expect(resolved).toEqual({
			source: "catalog",
			target: { modelId: "vision-fast", providerId: "provider-a" },
		});
	});

	test("falls back to the active conversation model when nothing else matches", async () => {
		const resolved = await resolver({
			active: { modelId: "slow-chat", providerId: "provider-a" },
		}).resolve("video.generate");
		expect(resolved).toEqual({
			source: "active",
			target: { modelId: "slow-chat", providerId: "provider-a" },
		});
	});

	test("never falls back to the active model for protocol-specific live roles", async () => {
		const resolved = await resolver({
			active: { modelId: "slow-chat", providerId: "provider-a" },
		}).resolve("audio.live_interactive");
		expect(resolved).toBeUndefined();
	});

	test("keeps the active-model fallback for non-protocol roles", async () => {
		const resolved = await resolver({
			active: { modelId: "slow-chat", providerId: "provider-a" },
		}).resolve("audio.tts");
		expect(resolved).toEqual({
			source: "active",
			target: { modelId: "slow-chat", providerId: "provider-a" },
		});
	});

	test("a conversation override wins over the configured policy", async () => {
		const resolved = await resolver({
			policies: [
				{
					capability: "embedding",
					primary: { modelId: "embed-2", providerId: "provider-b" },
				},
			],
		}).resolve("embedding", "embed-1");
		expect(resolved?.target).toEqual({ modelId: "embed-1", providerId: "provider-a" });
	});

	test("a configured id the catalog no longer offers never resolves to another model", async () => {
		const resolved = await resolver({ runtimeModelIds: { embedding: "gone" } }).resolve(
			"embedding",
		);
		expect(resolved?.source).toBe("catalog");
		expect(resolved?.target.modelId).toBe("embed-1");
	});
});
