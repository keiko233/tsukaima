import type { AnyTool } from "@tanstack/ai";
import { HARNESS_NAMES, type HarnessSurface } from "@tsukaima/contracts";
import type { AgentSurface } from "../agent/types.ts";
import {
	RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES,
	RESERVED_CHAT_ONLY_TOOL_NAMES,
	RESERVED_CODING_TOOL_NAMES,
	RESERVED_EXEC_TOOL_NAMES,
	RESERVED_GOAL_ONLY_TOOL_NAMES,
	RESERVED_REALTIME_ONLY_TOOL_NAMES,
	RESERVED_TASK_TOOL_NAMES,
	SurfaceIsolationError,
	type TsukaimaToolRegistration,
} from "./types.ts";

export const TSUKAIMA_CHAT_HARNESS_NAME = HARNESS_NAMES.chat;
export const TSUKAIMA_GOAL_HARNESS_NAME = HARNESS_NAMES.goal;
export const TSUKAIMA_WORKSPACE_HARNESS_NAME = HARNESS_NAMES.workspace;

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
		const names = [registration.name, registration.tool.name];
		if (
			registration.surface === "realtime" ||
			names.some((name) => RESERVED_REALTIME_ONLY_TOOL_NAMES.has(name))
		) {
			return false;
		}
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
		if (names.some((name) => RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES.has(name))) {
			return false;
		}
		return registration.surface === "coding" || registration.surface === "both";
	});
	if (surface === "chat" || surface === "goal") {
		assertNoCodingToolsOnChatSurface(allowed);
	}
	return allowed.map((registration) => registration.tool);
}

/**
 * Constructive 4-surface isolation invariant assertion.
 * Throws `SurfaceIsolationError` if any tool registration violates surface boundaries.
 */
export function assertSurfaceToolIsolation(
	surface: AgentSurface,
	registrations: readonly TsukaimaToolRegistration[],
): void {
	for (const registration of registrations) {
		const names = [registration.name, registration.tool.name];
		switch (surface) {
			case "chat": {
				if (
					registration.surface === "coding" ||
					registration.surface === "workspace" ||
					registration.surface === "goal" ||
					registration.surface === "maintenance" ||
					registration.surface === "realtime" ||
					names.some(
						(n) =>
							RESERVED_CODING_TOOL_NAMES.has(n) ||
							RESERVED_GOAL_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_REALTIME_ONLY_TOOL_NAMES.has(n) ||
							n === "parent_steer",
					)
				) {
					throw new SurfaceIsolationError("chat", registration.name);
				}
				break;
			}
			case "sidechat": {
				throw new SurfaceIsolationError("sidechat", registration.name);
			}
			case "workspace":
			case "coding": {
				if (
					registration.surface === "chat" ||
					registration.surface === "goal" ||
					registration.surface === "realtime" ||
					names.some(
						(n) =>
							RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_CHAT_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_GOAL_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_REALTIME_ONLY_TOOL_NAMES.has(n),
					)
				) {
					throw new SurfaceIsolationError("workspace", registration.name);
				}
				break;
			}
			case "goal": {
				if (
					registration.surface === "coding" ||
					registration.surface === "workspace" ||
					registration.surface === "chat" ||
					registration.surface === "realtime" ||
					names.some(
						(n) =>
							RESERVED_CODING_TOOL_NAMES.has(n) ||
							RESERVED_CHAT_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_EXEC_TOOL_NAMES.has(n) ||
							RESERVED_REALTIME_ONLY_TOOL_NAMES.has(n),
					)
				) {
					throw new SurfaceIsolationError("goal", registration.name);
				}
				break;
			}
			case "maintenance": {
				if (
					registration.surface === "chat" ||
					registration.surface === "goal" ||
					registration.surface === "realtime" ||
					names.some(
						(n) =>
							RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_CHAT_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_GOAL_ONLY_TOOL_NAMES.has(n) ||
							RESERVED_REALTIME_ONLY_TOOL_NAMES.has(n),
					)
				) {
					throw new SurfaceIsolationError("workspace", registration.name);
				}
				break;
			}
			case "realtime": {
				if (
					registration.surface !== "realtime" ||
					names.some((n) => RESERVED_TASK_TOOL_NAMES.has(n)) ||
					!RESERVED_REALTIME_ONLY_TOOL_NAMES.has(registration.name) ||
					!RESERVED_REALTIME_ONLY_TOOL_NAMES.has(registration.tool.name)
				) {
					throw new SurfaceIsolationError("realtime", registration.name);
				}
				break;
			}
			default: {
				// oxlint-disable-next-line eslint/no-underscore-dangle
				const _exhaustive: never = surface;
				throw new SurfaceIsolationError(surface, registration.name);
			}
		}
	}
}
