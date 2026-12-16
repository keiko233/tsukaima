import type { AnyTool } from "@tanstack/ai";
import { HARNESS_NAMES, type HarnessSurface } from "@tsukaima/contracts";
import {
	RESERVED_CODING_TOOL_NAMES,
	SurfaceIsolationError,
	type TsukaimaToolRegistration,
} from "./types.ts";

export const TSUKAIMA_CHAT_HARNESS_NAME = HARNESS_NAMES.chat;
export const TSUKAIMA_GOAL_HARNESS_NAME = HARNESS_NAMES.goal;
export const TSUKAIMA_WORKSPACE_HARNESS_NAME = HARNESS_NAMES.workspace;

export {
	TanStackConversationHost,
	type ConversationHostLike,
	type TanStackConversationHostOptions,
	type TsukaimaConversationHost,
} from "./chat-host.ts";
export {
	createAdapterBackedModelPort,
	createFakeTextAdapter,
	modelPortToTextAdapter,
	type AdapterBackedModelEntry,
	type CreateAdapterBackedModelPortOptions,
} from "./model-port-adapter.ts";
export {
	activityIdFromSubmissionRequestId,
	activitySubmissionRequestId,
	type ActivityWindowEvent,
	type AdmittedTurn,
	type AppendConversationInput,
	type AppendConversationResult,
	type BackgroundTurnImage,
	type BackgroundTurnInput,
	type BackgroundTurnOrigin,
	type BackgroundTurnResult,
	type CompactConversationResult,
	type ConversationAgentSettings,
	type ConversationAnswer,
	type ConversationContextInspection,
	type DurableConversationHostOptions,
	type InspectConversationContextOptions,
	type LiveRunSnapshot,
	type RawHostToolInfo,
	type SeedConversationBaselineResult,
	type SubmissionAnswerResolution,
	type ToolDescriptionResolver,
} from "./chat-host-types.ts";
export {
	ChatToolCatalog,
	type BridgedToolEntry,
	type ThreadToolAccessState,
} from "./tool-bridge.ts";
export {
	RESERVED_CODING_TOOL_NAMES,
	SurfaceIsolationError,
	type OpenAIStreamSanitizerOptions,
	type ResolveModelAdapterInput,
	type ResolvedModelAdapter,
	type TsukaimaConversationHostPort,
	type TsukaimaMcpMediaBridge,
	type TsukaimaModelAdapterPort,
	type TsukaimaPersistenceBundle,
	type TsukaimaToolRegistration,
	type TsukaimaToolSurface,
	type TsukaimaWorkspaceRunnerPort,
	type TsukaimaWorkspaceTurnInput,
	type TsukaimaWorkspaceTurnResult,
} from "./types.ts";

/**
 * Assert that a chat surface registration set never contains coding-only or reserved filesystem /
 * shell execution tools. Ordinary IM conversations must never receive coding execution tools.
 */
export function assertNoCodingToolsOnChatSurface(
	registrations: readonly TsukaimaToolRegistration[],
): void {
	for (const registration of registrations) {
		if (
			registration.surface === "coding" ||
			RESERVED_CODING_TOOL_NAMES.has(registration.name) ||
			RESERVED_CODING_TOOL_NAMES.has(registration.tool.name)
		) {
			throw new SurfaceIsolationError("chat", registration.name);
		}
	}
}

/**
 * Filter unified tool registrations for a target harness surface
 * (`chat`, `goal`, or `workspace`). Chat and Goal surfaces always strip coding-only and
 * reserved coding tools; the Goal surface is a non-coding operational surface.
 */
export function filterToolsForSurface(
	registrations: readonly TsukaimaToolRegistration[],
	surface: HarnessSurface,
): AnyTool[] {
	const allowed = registrations.filter((registration) => {
		if (surface === "chat" || surface === "goal") {
			if (registration.surface === "coding") return false;
			if (
				RESERVED_CODING_TOOL_NAMES.has(registration.name) ||
				RESERVED_CODING_TOOL_NAMES.has(registration.tool.name)
			) {
				return false;
			}
			return true;
		}
		return registration.surface === "coding" || registration.surface === "both";
	});
	if (surface === "chat" || surface === "goal") {
		assertNoCodingToolsOnChatSurface(allowed);
	}
	return allowed.map((registration) => registration.tool);
}
