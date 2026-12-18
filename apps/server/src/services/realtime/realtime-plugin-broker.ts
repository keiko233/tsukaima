import type {
	PluginLiveSessionProvider,
	PluginModelInfo,
	PluginModelProvider,
	PluginModelQuery,
} from "@tsukaima/sdk";
import type { RealtimeSessionModelBroker } from "./realtime-session-core.ts";

export interface RealtimeModelCatalogPort {
	listModels(query?: PluginModelQuery): Promise<readonly PluginModelInfo[]>;
	modelProvider(providerId: string): PluginModelProvider | undefined;
	modelProviders(): readonly PluginModelProvider[];
}

async function resolveLiveSession(
	catalog: RealtimeModelCatalogPort,
	providerId: string | undefined,
): Promise<PluginLiveSessionProvider> {
	if (providerId !== undefined) {
		const provider = catalog.modelProvider(providerId);
		if (provider === undefined) throw new Error("Model provider is not registered");
		if ((await provider.isConfigured?.()) === false) {
			throw new Error("Live interaction provider is not configured");
		}
		if (provider.liveSession === undefined) {
			throw new Error("Model provider does not support live interactions");
		}
		return provider.liveSession;
	}
	let unconfigured = false;
	for (const provider of catalog.modelProviders()) {
		if (provider.liveSession === undefined) continue;
		if ((await provider.isConfigured?.()) === false) {
			unconfigured = true;
			continue;
		}
		return provider.liveSession;
	}
	throw new Error(
		unconfigured
			? "Live interaction provider is not configured"
			: "No live interaction provider is registered",
	);
}

/** Adapts the plugin model catalog into the narrow broker port used by realtime sessions. */
export function createPluginHostRealtimeBroker(
	pluginHost: () => RealtimeModelCatalogPort,
): RealtimeSessionModelBroker {
	const liveSession = (providerId: string | undefined) =>
		resolveLiveSession(pluginHost(), providerId);
	return {
		async cancelLiveInteraction(request) {
			return await (await liveSession(request.providerId)).cancelLiveInteraction(request);
		},
		async createLiveInteraction(request) {
			return await (await liveSession(request.providerId)).createLiveInteraction(request);
		},
		async listModels(query) {
			return await pluginHost().listModels(query);
		},
		async mintLiveEphemeralToken(request) {
			return await (await liveSession(request.providerId)).mintLiveEphemeralToken(request);
		},
		async openLiveServerWebSocket(request) {
			return await (await liveSession(request.providerId)).openLiveServerWebSocket(request);
		},
		async revokeLiveEphemeralToken(request) {
			return await (await liveSession(request.providerId)).revokeLiveEphemeralToken(request);
		},
	};
}
