import type { PluginStatusSnapshot } from "@tsukaima/contracts";
import type { PluginPermission } from "./permissions.ts";

export type PluginUiSlot =
	| "panel"
	| "conversation-action"
	| "message-card"
	| "settings-form"
	| "approval-card";

export interface PluginUiDefinition {
	kind: PluginUiSlot;
	id: string;
	title: string;
	component: string;
	data: Record<string, unknown>;
	/** Declarative component registry version. */
	version?: string;
	requiredPermissions?: readonly PluginPermission[];
	i18nKeys?: readonly string[];
	slot?: PluginUiSlot;
	/** Data contract for the declarative component. */
	schema?: Record<string, unknown>;
}

export type PluginStatusListener = (status: PluginStatusSnapshot | null) => void;

export type PluginHookName =
	| "message.received"
	| "activity.opened"
	| "activity.closed"
	| "agent.activity"
	| "before.agent"
	| "before.reply"
	| "reply.transform"
	| "after.reply"
	| "task.created"
	| "task.completed"
	| "channel.connected"
	| "channel.disconnected"
	| "schedule.changed"
	| "session.baseline"
	| "tools.changed"
	| "tool.compression.alert"
	| "workspace.status"
	| "goal.external_event"
	| "goal.updated"
	| "agent_task.updated"
	| "inbox.changed"
	| "queue.changed";

export interface PluginHook {
	name: PluginHookName;
	handler: (payload: unknown) => unknown | Promise<unknown>;
}
