"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useMemo, useRef, type ComponentType } from "react";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type {
	PluginGoalsApi,
	PluginInspectorHostApi,
	PluginInspectorProps,
	PluginNavigationApi,
	PluginPanelContextValue,
} from "@tsukaima/sdk/ui";
import { client, orpc, type PluginRow } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { Inspector, useInspectorState } from "@/routes/_modules/shell/inspector-frame";

export function usePluginHostContext({
	i18n,
	navigation,
	plugin,
}: {
	readonly i18n: PluginI18n | null;
	readonly navigation: PluginNavigationApi;
	readonly plugin: PluginRow;
}): {
	readonly context: PluginPanelContextValue;
	readonly refresh: () => Promise<void>;
	readonly saveConfig: (patch: Record<string, unknown>) => Promise<void>;
	readonly savingConfig: boolean;
} {
	const toast = useToast();
	const queryClient = useQueryClient();
	const connection = useConnection();
	const inspectorDestinationId = `plugin:${plugin.id}`;
	const inspectorState = useInspectorState(inspectorDestinationId);

	const updateConfig = useMutation(
		orpc.admin.plugins.updateConfig.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
			},
		}),
	);

	const toastRef = useRef(toast);
	toastRef.current = toast;
	const updateConfigRef = useRef(updateConfig);
	updateConfigRef.current = updateConfig;

	const refresh = useCallback(async () => {
		try {
			await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
		} catch (error) {
			toastRef.current.error(m.plugins_status_refresh_failed(), {
				description: errorMessage(error),
			});
		}
	}, [queryClient]);

	const locale = getLocale();
	const fallbackI18n = useMemo<PluginI18n>(
		() => ({
			formatDate: (value: Date | number | string) => String(value),
			formatNumber: (value: number) => String(value),
			locale,
			locales: [locale],
			t: (key: string) => key,
		}),
		[locale],
	);

	const saveConfig = useCallback(
		async (patch: Record<string, unknown>) => {
			await updateConfigRef.current.mutateAsync({ config: patch, pluginId: plugin.id });
		},
		[plugin.id],
	);

	const configApi = useMemo(
		() => ({
			save: saveConfig,
			saving: updateConfig.isPending,
			secretsSet: plugin.secretsSet,
			value: plugin.config,
		}),
		[plugin.config, plugin.secretsSet, saveConfig, updateConfig.isPending],
	);

	const notifyApi = useMemo(
		() => ({
			error: (message: string, detail?: string) =>
				toastRef.current.error(message, detail === undefined ? undefined : { description: detail }),
			info: (message: string, detail?: string) =>
				toastRef.current.info(message, detail === undefined ? undefined : { description: detail }),
			success: (message: string, detail?: string) =>
				toastRef.current.success(
					message,
					detail === undefined ? undefined : { description: detail },
				),
			undo: (message: string, onUndo: () => void | Promise<void>) =>
				toastRef.current.show({ title: message, undo: onUndo }),
		}),
		[],
	);

	const rpcApi = useMemo(
		() => ({
			call: async <T>(method: string, input?: unknown): Promise<T> =>
				(await client.admin.plugins.rpc({ input, method, pluginId: plugin.id })) as T,
		}),
		[plugin.id],
	);

	// Narrow read-only goal queries are exposed only to trusted (built-in / first-party) panels.
	const trusted = plugin.kind !== "third-party";
	const goalsApi = useMemo<PluginGoalsApi | undefined>(() => {
		if (!trusted) return undefined;
		return {
			events: (goalId, options) =>
				client.admin.goals.events({
					goalId,
					...(options?.limit === undefined ? {} : { limit: options.limit }),
					...(options?.tail === undefined ? {} : { tail: options.tail }),
				}),
			listForTarget: (targetId, options) =>
				client.admin.goals.list({
					targetId,
					...(options?.limit === undefined ? {} : { limit: options.limit }),
				}),
		};
	}, [trusted]);

	const InspectorComponent = useMemo<ComponentType<PluginInspectorProps>>(
		() =>
			function PluginHostInspector({ actions, children, title }: PluginInspectorProps) {
				return createElement(Inspector, {
					destinationId: inspectorDestinationId,
					title,
					children,
					...(actions === undefined ? {} : { actions }),
				});
			},
		[inspectorDestinationId],
	);

	const inspectorApi = useMemo<PluginInspectorHostApi>(
		() => ({
			Component: InspectorComponent,
			compact: inspectorState.compact,
			open: inspectorState.open,
			setOpen: inspectorState.setOpen,
			toggle: inspectorState.toggle,
			wide: inspectorState.wide,
		}),
		[
			InspectorComponent,
			inspectorState.compact,
			inspectorState.open,
			inspectorState.setOpen,
			inspectorState.toggle,
			inspectorState.wide,
		],
	);

	const i18nApi = i18n ?? fallbackI18n;
	const context = useMemo<PluginPanelContextValue>(
		() => ({
			config: configApi,
			connection,
			...(goalsApi === undefined ? {} : { goals: goalsApi }),
			i18n: i18nApi,
			inspector: inspectorApi,
			navigation,
			notify: notifyApi,
			plugin,
			refresh,
			rpc: rpcApi,
			status: plugin.status,
		}),
		[
			configApi,
			connection,
			goalsApi,
			i18nApi,
			inspectorApi,
			navigation,
			notifyApi,
			plugin,
			plugin.status,
			refresh,
			rpcApi,
		],
	);

	return {
		context,
		refresh,
		saveConfig,
		savingConfig: updateConfig.isPending,
	};
}
