import type { PluginContext, PluginTool, ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import { MEDIA_MODALITIES, type MediaModality } from "./config.ts";
import { MEDIA_UNDERSTANDING_MODEL_NAME, MEDIA_UNDERSTANDING_TOOL } from "./manifest.ts";
import type { MediaUnderstandingService } from "./service.ts";

const AUDIT_ACTION = "media-understanding.inspect";

const text = (value: unknown): ToolResult => ({
	content: [{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" }],
});

function stringInput(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function modalityInput(input: Record<string, unknown>): MediaModality | undefined {
	const value = stringInput(input, "modality");
	return MEDIA_MODALITIES.find((modality) => modality === value);
}

/**
 * Confirms the requested media is referenced by a recent message in the caller's own
 * conversation. Without this a tool call could read any stored blob by guessing an id.
 */
async function referencedInConversation(
	context: PluginContext,
	invocation: ToolInvocationContext,
	mediaId: string,
): Promise<boolean> {
	const conversations = context.conversations;
	const conversationId = invocation.conversationId;
	if (conversations === undefined || conversationId === undefined) return true;
	try {
		const messages = await conversations.recentMessages(conversationId, 50);
		return messages.some((message) =>
			(message.parts ?? []).some(
				(part) =>
					part.type !== "text" && part.type !== "channel-native" && part.mediaId === mediaId,
			),
		);
	} catch {
		// A conversation read failure must not turn into a blanket allow.
		return false;
	}
}

async function deny(
	context: PluginContext,
	invocation: ToolInvocationContext,
	reason: string,
	mediaId: string | undefined,
): Promise<ToolResult> {
	try {
		await context.audit?.record({
			action: AUDIT_ACTION,
			...(invocation.senderPlatformId === undefined
				? {}
				: { actorId: invocation.senderPlatformId }),
			actorKind: invocation.senderPlatformId === undefined ? "agent" : "user",
			payload: { reason },
			reason,
			result: "denied",
			...(mediaId === undefined ? {} : { targetId: mediaId }),
			targetKind: "media",
		});
	} catch {}
	return text({ error: reason });
}

export function registerMediaUnderstandingTools(
	context: PluginContext,
	service: MediaUnderstandingService,
): void {
	const tool: PluginTool = {
		description: service.config.toolDescription,
		async execute(input, invocation) {
			if (!service.config.enabled) return text({ error: "disabled" });
			const mediaId = stringInput(input, "mediaId");
			if (mediaId === undefined) return text({ error: "media_id_required" });
			// Existence first: an id that is not in the store at all is a mistake worth naming, and
			// it must not be reported as a scope violation that looks like a policy denial.
			const record = await context.media?.findById(mediaId).catch(() => undefined);
			if (record === undefined) return text({ error: "media_not_found" });
			if (!(await referencedInConversation(context, invocation, mediaId))) {
				return await deny(context, invocation, "media_not_in_conversation", mediaId);
			}
			const requested = modalityInput(input);
			const modality =
				requested ??
				(record.kind === "video"
					? "video"
					: record.kind === "audio"
						? "audio"
						: record.kind === "image" || record.kind === "sticker"
							? "image"
							: undefined);
			if (modality === undefined) return text({ error: "unsupported_media_kind" });

			const outcome = await service.analyze({
				mediaId,
				modality,
				...(stringInput(input, "question") === undefined
					? {}
					: { question: stringInput(input, "question") }),
				...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
			});
			if (!outcome.ok) {
				context.logger.debug("media analysis failed", {
					mediaId,
					modality,
					reason: outcome.reason,
				});
				return text({ error: outcome.reason, mediaId, modality });
			}
			context.logger.debug("media analysis completed", {
				mediaId,
				modality,
				via: outcome.via,
			});
			return text(
				[
					`Analysis of the ${modality} (${record.mimeType}) via ${outcome.via}:`,
					"",
					outcome.text,
				].join("\n"),
			);
		},
		modelName: MEDIA_UNDERSTANDING_MODEL_NAME,
		name: MEDIA_UNDERSTANDING_TOOL,
		parameters: {
			properties: {
				mediaId: {
					description:
						"Canonical media id taken from the message text, for example `[video mediaId=…]`.",
					type: "string",
				},
				modality: {
					description: "Optional hint; inferred from the stored media kind when omitted.",
					enum: [...MEDIA_MODALITIES],
					type: "string",
				},
				question: {
					description: "What to find out. Omit for a general description of the media.",
					type: "string",
				},
			},
			required: ["mediaId"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			maxPayloadBytes: 8_192,
			surface: "chat",
			timeoutMs: 120_000,
		},
		requiredPermissions: ["tools", "media.read"],
	};
	context.tools.register(tool);
}
