import {
	ToolPolicyGate,
	type AuthChain,
	type DurableExtension,
	type DurableToolRegistration,
} from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import {
	ADMIN_CONFIG_TOOL_NAME,
	createAdminConfigToolRegistration,
	type AdminConfigToolOptions,
} from "./admin-config-tool.ts";
import {
	ADMIN_HOST_TOOL_NAME,
	createAdminHostToolRegistration,
	type AdminHostToolOptions,
} from "./admin-host-tool.ts";
import {
	ADMIN_RUNTIME_TOOL_NAME,
	createAdminRuntimeToolRegistration,
	type AdminRuntimeToolOptions,
} from "./admin-runtime-tool.ts";
import { createServerAuditSink } from "./auth-chain-factory.ts";

export const CONSOLIDATED_ADMIN_TOOLS_EXTENSION_NAME = "tsukaima-admin-tools";
export const CONSOLIDATED_ADMIN_TOOL_NAMES = [
	ADMIN_HOST_TOOL_NAME,
	ADMIN_CONFIG_TOOL_NAME,
	ADMIN_RUNTIME_TOOL_NAME,
] as const;

export interface ConsolidatedAdminToolsOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly config?:
		| Omit<AdminConfigToolOptions, "gate" | "logger" | "resolveAuthChain">
		| undefined;
	readonly gate?: ToolPolicyGate | undefined;
	readonly host?: Omit<AdminHostToolOptions, "gate" | "logger" | "resolveAuthChain"> | undefined;
	readonly logger: Logger;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	readonly runtime?:
		| Omit<AdminRuntimeToolOptions, "gate" | "logger" | "resolveAuthChain">
		| undefined;
}

/**
 * Registers the consolidated admin_host, admin_config, and admin_runtime tools behind a single
 * ToolPolicyGate and two-phase AuditEntry sink.
 */
export function createConsolidatedAdminToolsExtension(
	options: ConsolidatedAdminToolsOptions,
): DurableExtension {
	const gate =
		options.gate ??
		new ToolPolicyGate({
			audit: createServerAuditSink(options.audit),
		});

	const tools: DurableToolRegistration[] = [];
	if (options.host !== undefined) {
		tools.push(
			createAdminHostToolRegistration({
				...options.host,
				gate,
				logger: options.logger,
				resolveAuthChain: options.resolveAuthChain,
			}),
		);
	}
	if (options.config !== undefined) {
		tools.push(
			createAdminConfigToolRegistration({
				...options.config,
				gate,
				logger: options.logger,
				resolveAuthChain: options.resolveAuthChain,
			}),
		);
	}
	if (options.runtime !== undefined) {
		tools.push(
			createAdminRuntimeToolRegistration({
				...options.runtime,
				gate,
				logger: options.logger,
				resolveAuthChain: options.resolveAuthChain,
			}),
		);
	}

	return {
		name: CONSOLIDATED_ADMIN_TOOLS_EXTENSION_NAME,
		tools,
	};
}

export {
	ADMIN_CONFIG_TOOL_NAME,
	ADMIN_HOST_TOOL_NAME,
	ADMIN_RUNTIME_TOOL_NAME,
	createAdminConfigToolRegistration,
	createAdminHostToolRegistration,
	createAdminRuntimeToolRegistration,
};
export { resolveConfinedHostPath } from "./admin-host-tool.ts";
