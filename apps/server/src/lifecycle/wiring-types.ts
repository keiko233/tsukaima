import type { RestartMode, RestartStatus } from "@tsukaima/contracts";
import type {
	ConversationGatePort,
	TanStackConversationHost,
	TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { BackupDrillReport } from "@tsukaima/migration";
import type { RuntimeSettings } from "../runtime-settings.ts";
import type { McpOAuthCallbackHandler } from "./plugin-bindings.ts";
import type { LifecycleState } from "./types.ts";

export interface LifecycleHostCallbacks {
	readonly applyRuntimeSettings: (settings: RuntimeSettings) => Promise<void>;
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly cancelRestart: (reason?: string) => Promise<boolean>;
	readonly conversationGateService: () => ConversationGatePort | undefined;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly currentState: () => LifecycleState["state"];
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly harnessPersistence: () => TsukaimaPersistenceBundle | undefined;
	readonly mcpOAuthCallback: {
		readonly get: () => McpOAuthCallbackHandler | undefined;
		readonly set: (handler: McpOAuthCallbackHandler | undefined) => void;
	};
	readonly refreshActiveModelProvider: () => Promise<void>;
	readonly runBackupDrill: (runId?: string) => Promise<BackupDrillReport>;
	readonly scheduleRestart: (input?: {
		readonly delaySeconds?: number;
		readonly mode?: RestartMode;
		readonly reason?: string;
		readonly requestedBy?: string;
	}) => Promise<RestartStatus>;
	readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
	readonly setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
	readonly updatePluginConfig: (pluginId: string, patch: Record<string, unknown>) => Promise<void>;
}
