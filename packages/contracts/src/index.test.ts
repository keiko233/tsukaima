import { describe, expect, test } from "bun:test";
import {
	HARNESS_NAMES,
	adminEventSchema,
	activityAggregationPolicySchema,
	agentLinkSurfaceSchema,
	conversationPolicyFromActivityAggregation,
	conversationCompactionPresets,
	conversationPolicyPatchSchema,
	conversationPolicySchema,
	defaultActivityAggregationPolicy,
	defaultConversationPolicy,
	harnessSessionDescriptorSchema,
	mcpMediaBridgeResultSchema,
	outboundEmojiSanitizeResultSchema,
	runtimeSettingsPatchSchema,
	runtimeSettingsSchema,
} from "./index.ts";

describe("contracts", () => {
	test("widened activity aggregation policy maps legacy fields", () => {
		expect(activityAggregationPolicySchema.parse(defaultActivityAggregationPolicy)).toEqual({
			maxMessages: 20,
			windowMs: 6_000,
		});
		expect(activityAggregationPolicySchema.parse({ maxMessages: 1, windowMs: 2_000 })).toEqual({
			maxMessages: 1,
			windowMs: 2_000,
		});
		const mapped = conversationPolicyFromActivityAggregation({
			maxMessages: 7,
			windowMs: 1_250,
		});
		expect(mapped.pacing.burstMaxMessages).toBe(7);
		expect(mapped.pacing.burstSettleMs).toBe(1_250);
		expect(mapped.pacing.burstMaxWaitMs).toBe(15_000);
	});

	test("validates the full versioned conversation policy and defaults", () => {
		expect(conversationPolicySchema.parse({})).toEqual(defaultConversationPolicy);
		expect(defaultConversationPolicy.version).toBe(1);
		expect(defaultConversationPolicy.trigger.privateAccess).toBe("open");
		expect(defaultConversationPolicy.pacing.burstMaxMessages).toBe(20);
		expect(defaultConversationPolicy.pacing.stripMarkdown).toBe(true);
		expect(defaultConversationPolicy.pacing.emojiPolicy).toBe("forbid");
		expect(defaultConversationPolicy.compaction.reserveTokens).toBe(16_384);
		expect(defaultConversationPolicy.compaction.keepRecentTokens).toBe(20_000);
		expect(defaultConversationPolicy.compaction.backgroundTokens).toBe(32_768);
		expect(defaultConversationPolicy.compaction.triggerTokens).toBe(0);
		expect(() => conversationPolicySchema.parse({ steerWhenBusy: "later" })).toThrow();
		expect(() =>
			conversationPolicySchema.parse({ trigger: { privateAccess: "friends" } }),
		).toThrow();
		expect(() => conversationPolicySchema.parse({ compaction: { reserveTokens: -1 } })).toThrow();
	});

	test("carries model and reasoning overrides without disturbing defaults", () => {
		const model = { modelId: "strong-chat", providerId: "provider-a" };
		const parsed = conversationPolicySchema.parse({ model, thinking: "high" });
		expect(parsed.model).toEqual(model);
		expect(parsed.thinking).toBe("high");
		expect(conversationPolicySchema.parse({}).model).toBeUndefined();
		expect(conversationPolicyPatchSchema.parse({ model: null, thinking: null })).toEqual({
			model: null,
			thinking: null,
		});
		expect(
			runtimeSettingsSchema.parse({
				chatModel: model,
				chatThinking: "low",
				logLevel: "info",
				workspaceModel: { modelId: "strong-code", providerId: "provider-a" },
				workspaceThinking: "max",
			}),
		).toMatchObject({
			chatModel: model,
			chatThinking: "low",
			workspaceModel: { modelId: "strong-code", providerId: "provider-a" },
			workspaceThinking: "max",
		});
		expect(
			runtimeSettingsPatchSchema.parse({
				chatModel: null,
				workspaceThinking: "xhigh",
			}),
		).toEqual({ chatModel: null, workspaceThinking: "xhigh" });
	});

	test("compaction presets move from late to early and keep the balanced defaults", () => {
		const { aggressive, balanced, conservative } = conversationCompactionPresets;
		expect(conservative.reserveTokens).toBeLessThan(balanced.reserveTokens);
		expect(balanced.reserveTokens).toBeLessThan(aggressive.reserveTokens);
		expect(conservative.keepRecentTokens).toBeGreaterThan(balanced.keepRecentTokens);
		expect(balanced.keepRecentTokens).toBeGreaterThan(aggressive.keepRecentTokens);
		expect(defaultConversationPolicy.compaction).toMatchObject(balanced);
		expect(conservative.triggerTokens).toBe(0);
		expect(aggressive.triggerTokens).toBe(0);
	});

	test("rejects unknown keys in full and patch documents instead of dropping them", () => {
		expect(() => conversationPolicySchema.parse({ unexpected: true })).toThrow();
		expect(() => conversationPolicyPatchSchema.parse({ pacing: { unknownSetting: 1 } })).toThrow();
		expect(() => conversationPolicySchema.parse({ trigger: { unknownTrigger: true } })).toThrow();
		expect(() =>
			conversationPolicyPatchSchema.parse({ compaction: { unknownSetting: 1 } }),
		).toThrow();
	});

	test("validates admin events", () => {
		expect(
			adminEventSchema.parse({
				conversationId: "conversation-1",
				messageId: "message-1",
				type: "message.appended",
			}),
		).toEqual({
			conversationId: "conversation-1",
			messageId: "message-1",
			type: "message.appended",
		});
		expect(() => adminEventSchema.parse({ type: "message.appended" })).toThrow();
	});

	test("validates TanStack AI harness, emoji guardrail, and MCP media bridge contracts", () => {
		expect(agentLinkSurfaceSchema.parse("realtime")).toBe("realtime");
		expect(() => agentLinkSurfaceSchema.parse("coding")).toThrow();

		expect(
			harnessSessionDescriptorSchema.parse({
				endpoint: "/api/harness/chat",
				harness: HARNESS_NAMES.chat,
				surface: "chat",
				threadId: "conv-1",
			}),
		).toEqual({
			endpoint: "/api/harness/chat",
			harness: "tsukaima/chat",
			surface: "chat",
			threadId: "conv-1",
		});

		expect(
			outboundEmojiSanitizeResultSchema.parse({
				becameEmpty: false,
				hadEmoji: true,
				policy: "forbid",
				removed: ["😄"],
				removedCount: 1,
				text: "hello",
			}),
		).toMatchObject({ hadEmoji: true, policy: "forbid", removedCount: 1, text: "hello" });

		expect(
			mcpMediaBridgeResultSchema.parse({
				ingested: [
					{
						height: 512,
						kind: "image",
						mediaId: "media-1",
						mimeType: "image/png",
						sha256: "abc123",
						sizeBytes: 1024,
						source: "inline-image",
						width: 512,
					},
				],
			}),
		).toMatchObject({ stagedInputMediaIds: [] });

		expect(conversationPolicyPatchSchema.parse({ pacing: { emojiPolicy: "allow" } })).toEqual({
			pacing: { emojiPolicy: "allow" },
		});
		expect(() =>
			conversationPolicyPatchSchema.parse({ pacing: { emojiPolicy: "maybe" } }),
		).toThrow();
	});
});
