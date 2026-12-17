"use client";

import { useQuery } from "@tanstack/react-query";
import {
	PluginPanelProvider,
	type PluginI18n,
	type PluginNavigationApi,
	type PluginOverlayDefinition,
} from "@tsukaima/sdk/ui";
import { Component, useEffect, useMemo, useState, type ReactNode } from "react";
import { orpc, type PluginRow } from "@/lib/api";
import { getLocale } from "@/paraglide/runtime";
import { pluginOverlayLoader } from "@/plugins/registry";
import { usePluginHostContext } from "../../(system)/_modules/use-plugin-host-context";

const OVERLAY_NAVIGATION: PluginNavigationApi = {
	activePanelId: undefined,
	setActivePanelId: () => {},
	setSubView: () => {},
	subView: undefined,
};

class OverlayBoundary extends Component<
	{ readonly children: ReactNode },
	{ readonly failed: boolean }
> {
	override state = { failed: false };

	static getDerivedStateFromError(): { readonly failed: boolean } {
		return { failed: true };
	}

	override render(): ReactNode {
		if (this.state.failed) return null;
		return this.props.children;
	}
}

function PluginOverlayProvider({
	definition,
	plugin,
}: {
	readonly definition: PluginOverlayDefinition;
	readonly plugin: PluginRow;
}) {
	const i18n: PluginI18n | null = definition.i18n?.bind(getLocale()) ?? null;
	const { context } = usePluginHostContext({
		i18n,
		navigation: OVERLAY_NAVIGATION,
		plugin,
	});
	const Overlay = definition.component;
	return (
		<OverlayBoundary>
			<PluginPanelProvider value={context}>
				<Overlay />
			</PluginPanelProvider>
		</OverlayBoundary>
	);
}

function PluginOverlayMount({ plugin }: { readonly plugin: PluginRow }) {
	const loader = useMemo(() => pluginOverlayLoader(plugin.id), [plugin.id]);
	const [definition, setDefinition] = useState<PluginOverlayDefinition | null>(null);

	useEffect(() => {
		if (loader === undefined) {
			setDefinition(null);
			return;
		}
		let cancelled = false;
		void loader()
			.then((module) => {
				if (!cancelled) setDefinition(module.default);
			})
			.catch(() => {
				if (!cancelled) setDefinition(null);
			});
		return () => {
			cancelled = true;
		};
	}, [loader]);

	if (definition === null) return null;
	return <PluginOverlayProvider definition={definition} plugin={plugin} />;
}

/**
 * Mounts plugin overlays that must outlive route changes (for example, the device-control
 * floating video windows). Only plugins with a `ui-overlay.tsx` entry are considered.
 */
export function PluginOverlayHost() {
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const plugins = useMemo(
		() =>
			(pluginsQuery.data ?? []).filter(
				(plugin) =>
					plugin.enabled === 1 &&
					plugin.kind !== "third-party" &&
					pluginOverlayLoader(plugin.id) !== undefined,
			),
		[pluginsQuery.data],
	);

	if (plugins.length === 0) return null;
	return (
		<>
			{plugins.map((plugin) => (
				<PluginOverlayMount key={plugin.id} plugin={plugin} />
			))}
		</>
	);
}
