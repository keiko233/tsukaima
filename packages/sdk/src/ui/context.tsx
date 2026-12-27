"use client";

import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from "react";
import type { PluginRow, PluginStatusSnapshot } from "@tsukaima/contracts";
import type { PluginI18n } from "../i18n/index.ts";

export type PluginSummary = Pick<
	PluginRow,
	| "apiVersion"
	| "config"
	| "configSchema"
	| "enabled"
	| "id"
	| "kind"
	| "name"
	| "permissions"
	| "runMode"
	| "secretKeys"
	| "secretsSet"
	| "status"
	| "version"
>;

export interface PluginConfigApi {
	readonly value: Record<string, unknown>;
	readonly secretsSet: readonly string[];
	save(patch: Record<string, unknown>): Promise<void>;
	readonly saving: boolean;
}

export interface PluginNotifyApi {
	success(message: string, description?: string): void;
	error(message: string, description?: string): void;
	info(message: string, description?: string): void;
	undo?(message: string, onUndo: () => void | Promise<void>): void;
}

export interface PluginRpcApi {
	call<T = unknown>(method: string, input?: unknown): Promise<T>;
}

export interface PluginNavigationApi {
	readonly activePanelId: string | undefined;
	readonly subView: string | undefined;
	setActivePanelId(panelId: string): void;
	setSubView(view: string | undefined): void;
	/** Atomically switch both the active panel and optional sub-view in one navigation. */
	navigate?(panelId: string, subView?: string): void;
}

export interface PluginPanelContextValue {
	readonly plugin: PluginSummary;
	readonly status: PluginStatusSnapshot | null;
	readonly rpc: PluginRpcApi;
	readonly config: PluginConfigApi;
	readonly i18n: PluginI18n;
	readonly notify: PluginNotifyApi;
	readonly navigation?: PluginNavigationApi;
	refresh(): Promise<void>;
}

const NOOP_NAVIGATION: PluginNavigationApi = {
	activePanelId: undefined,
	navigate: () => {},
	setActivePanelId: () => {},
	setSubView: () => {},
	subView: undefined,
};

const PluginPanelContext = createContext<PluginPanelContextValue | null>(null);

export function PluginPanelProvider({
	value,
	children,
}: {
	value: PluginPanelContextValue;
	children: ReactNode;
}) {
	const latestRef = useRef(value);
	latestRef.current = value;

	const stableRpc = useMemo<PluginRpcApi>(
		() => ({
			call: <T = unknown,>(method: string, input?: unknown): Promise<T> =>
				latestRef.current.rpc.call<T>(method, input),
		}),
		[],
	);

	const stableNotify = useMemo<PluginNotifyApi>(
		() => ({
			error: (message: string, description?: string) =>
				latestRef.current.notify.error(message, description),
			info: (message: string, description?: string) =>
				latestRef.current.notify.info(message, description),
			success: (message: string, description?: string) =>
				latestRef.current.notify.success(message, description),
			undo: (message: string, onUndo: () => void | Promise<void>) =>
				latestRef.current.notify.undo?.(message, onUndo),
		}),
		[],
	);

	const stableRefresh = useCallback(() => latestRef.current.refresh(), []);

	const stableConfigSave = useCallback(
		(patch: Record<string, unknown>) => latestRef.current.config.save(patch),
		[],
	);

	const stableConfig = useMemo<PluginConfigApi>(
		() => ({
			save: stableConfigSave,
			saving: value.config.saving,
			secretsSet: value.config.secretsSet,
			value: value.config.value,
		}),
		[stableConfigSave, value.config.saving, value.config.secretsSet, value.config.value],
	);

	const localesKey = value.i18n.locales.join("\0");
	const stableI18n = useMemo<PluginI18n>(
		() => ({
			formatDate: (dateValue, options) => latestRef.current.i18n.formatDate(dateValue, options),
			formatNumber: (numValue, options) => latestRef.current.i18n.formatNumber(numValue, options),
			locale: value.i18n.locale,
			locales: value.i18n.locales,
			t: (key, params) => latestRef.current.i18n.t(key, params),
		}),
		[localesKey, value.i18n.locale, value.i18n.locales],
	);

	const setActivePanelId = useCallback((panelId: string) => {
		latestRef.current.navigation?.setActivePanelId(panelId);
	}, []);
	const setSubView = useCallback((view: string | undefined) => {
		latestRef.current.navigation?.setSubView(view);
	}, []);
	const navigate = useCallback((panelId: string, view?: string) => {
		const nav = latestRef.current.navigation;
		if (nav === undefined) return;
		if (nav.navigate !== undefined) {
			nav.navigate(panelId, view);
			return;
		}
		nav.setActivePanelId(panelId);
		nav.setSubView(view);
	}, []);
	const activePanelId = value.navigation?.activePanelId;
	const subView = value.navigation?.subView;
	const stableNavigation = useMemo<PluginNavigationApi>(
		() => ({
			activePanelId,
			navigate,
			setActivePanelId,
			setSubView,
			subView,
		}),
		[activePanelId, navigate, setActivePanelId, setSubView, subView],
	);

	const stableValue = useMemo<PluginPanelContextValue>(
		() => ({
			config: stableConfig,
			i18n: stableI18n,
			navigation: stableNavigation,
			notify: stableNotify,
			plugin: value.plugin,
			refresh: stableRefresh,
			rpc: stableRpc,
			status: value.status,
		}),
		[
			stableConfig,
			stableI18n,
			stableNavigation,
			stableNotify,
			stableRefresh,
			stableRpc,
			value.plugin,
			value.status,
		],
	);

	return <PluginPanelContext.Provider value={stableValue}>{children}</PluginPanelContext.Provider>;
}

export function usePluginPanel(): PluginPanelContextValue {
	const value = useContext(PluginPanelContext);
	if (value === null) {
		throw new Error("usePluginPanel must be used inside a plugin panel");
	}
	return value;
}

export function usePluginRpc(): PluginRpcApi {
	return usePluginPanel().rpc;
}

export function usePluginConfig(): PluginConfigApi {
	return usePluginPanel().config;
}

export function usePluginI18n(): PluginI18n {
	return usePluginPanel().i18n;
}

export function usePluginToast(): PluginNotifyApi {
	return usePluginPanel().notify;
}

export function usePluginNavigation(): PluginNavigationApi {
	return usePluginPanel().navigation ?? NOOP_NAVIGATION;
}
