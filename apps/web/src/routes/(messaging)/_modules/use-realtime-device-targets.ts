import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	DEVICE_SNAPSHOT_RPC,
	deviceControlTargetSnapshotSchema,
	isRealtimeEligibleDeviceTarget,
	type DeviceControlTargetSnapshot,
	type RealtimeDeviceTargetItem,
} from "@tsukaima/contracts";
import { useCallback, useMemo, useState } from "react";
import { client, orpc, type PluginRow } from "@/lib/api";

export const VOICE_ONLY_TARGET_VALUE = "__voice_only__";
export const REALTIME_TARGET_SNAPSHOT_POLL_MS = 10_000;

export type RealtimeTargetOptionBadge = "busy" | "takeover" | "unsupported";

export interface RealtimeTargetOptionItem {
	readonly badge: RealtimeTargetOptionBadge | null;
	readonly eligible: boolean;
	readonly label: string;
	readonly nodeId: string;
	readonly nodeName: string;
	readonly platform: RealtimeDeviceTargetItem["platform"];
	readonly resolution: RealtimeDeviceTargetItem["resolution"];
	readonly targetId: string;
}

export type RealtimeTargetSelectorKind =
	| "plugin_disabled"
	| "loading"
	| "rpc_error"
	| "empty_targets"
	| "ready_unselected"
	| "ready_selected"
	| "locked_active"
	| "active_target_disconnected"
	| "idle_target_offline";

export interface RealtimeTargetSelectorState {
	readonly activeBadge: "busy" | "takeover" | null;
	readonly canRefresh: boolean;
	readonly canStart: boolean;
	readonly effectiveTargetId: string | undefined;
	readonly hasUnsupportedOnlineTargets: boolean;
	readonly kind: RealtimeTargetSelectorKind;
	readonly options: readonly RealtimeTargetOptionItem[];
	readonly selectDisabled: boolean;
	readonly selectValue: string;
}

export function isDeviceControlPluginEnabled(
	row: Pick<PluginRow, "config" | "enabled" | "lifecycle" | "status"> | undefined,
): boolean {
	return (
		row !== undefined &&
		row.enabled === 1 &&
		row.lifecycle?.quarantinedAt == null &&
		row.config.enabled !== false &&
		row.status?.code !== "status_disabled"
	);
}

function buildTargetOptions(
	snapshot: DeviceControlTargetSnapshot | undefined,
	nowMs: number,
): readonly RealtimeTargetOptionItem[] {
	if (snapshot === undefined) return [];
	const items: RealtimeTargetOptionItem[] = [];
	for (const node of snapshot.nodes) {
		for (const target of node.targets) {
			const eligible = isRealtimeEligibleDeviceTarget(node, target);
			const takeover =
				typeof target.humanYieldUntilMs === "number" && target.humanYieldUntilMs > nowMs;
			const busy = target.autopilot?.active === true;
			const badge: RealtimeTargetOptionBadge | null = !eligible
				? "unsupported"
				: takeover
					? "takeover"
					: busy
						? "busy"
						: null;
			items.push({
				badge,
				eligible,
				label: target.label,
				nodeId: node.nodeId,
				nodeName: node.nodeName,
				platform: target.platform,
				resolution: target.resolution,
				targetId: target.targetId,
			});
		}
	}
	return items;
}

export function deriveRealtimeTargetSelectorState(input: {
	readonly boundTargetId: string | undefined;
	readonly nowMs?: number | undefined;
	readonly pluginEnabled: boolean;
	readonly pluginsLoading: boolean;
	readonly rpcError: boolean;
	readonly selectedValue: string | null;
	readonly sessionActive: boolean;
	readonly snapshot: DeviceControlTargetSnapshot | undefined;
	readonly snapshotLoading: boolean;
}): RealtimeTargetSelectorState {
	const nowMs = input.nowMs ?? Date.now();
	const options = buildTargetOptions(input.snapshot, nowMs);
	const eligibleOptions = options.filter((item) => item.eligible);
	const hasUnsupportedOnlineTargets = eligibleOptions.length === 0 && options.length > 0;
	const activePlugin = input.pluginEnabled && (input.snapshot?.enabled ?? true);

	if (input.sessionActive) {
		if (input.boundTargetId === undefined) {
			return {
				activeBadge: null,
				canRefresh: false,
				canStart: false,
				effectiveTargetId: undefined,
				hasUnsupportedOnlineTargets,
				kind: "locked_active",
				options,
				selectDisabled: true,
				selectValue: VOICE_ONLY_TARGET_VALUE,
			};
		}
		const targetGone =
			!activePlugin ||
			input.rpcError ||
			(input.snapshot !== undefined &&
				!eligibleOptions.some((item) => item.targetId === input.boundTargetId));
		return {
			activeBadge: null,
			canRefresh: false,
			canStart: false,
			effectiveTargetId: input.boundTargetId,
			hasUnsupportedOnlineTargets,
			kind: targetGone ? "active_target_disconnected" : "locked_active",
			options,
			selectDisabled: true,
			selectValue: input.boundTargetId,
		};
	}

	if (
		input.pluginsLoading ||
		(activePlugin && input.snapshotLoading && input.snapshot === undefined)
	) {
		return {
			activeBadge: null,
			canRefresh: false,
			canStart: false,
			effectiveTargetId: undefined,
			hasUnsupportedOnlineTargets: false,
			kind: "loading",
			options,
			selectDisabled: true,
			selectValue: "",
		};
	}

	if (!activePlugin) {
		return {
			activeBadge: null,
			canRefresh: false,
			canStart: true,
			effectiveTargetId: undefined,
			hasUnsupportedOnlineTargets: false,
			kind: "plugin_disabled",
			options: [],
			selectDisabled: true,
			selectValue: VOICE_ONLY_TARGET_VALUE,
		};
	}

	if (input.rpcError && input.snapshot === undefined) {
		const voiceOnly = input.selectedValue === VOICE_ONLY_TARGET_VALUE;
		return {
			activeBadge: null,
			canRefresh: true,
			canStart: voiceOnly,
			effectiveTargetId: undefined,
			hasUnsupportedOnlineTargets: false,
			kind: "rpc_error",
			options: [],
			selectDisabled: false,
			selectValue: voiceOnly ? VOICE_ONLY_TARGET_VALUE : "",
		};
	}

	const picked = input.selectedValue;
	const explicitTargetOffline =
		picked !== null &&
		picked !== "" &&
		picked !== VOICE_ONLY_TARGET_VALUE &&
		!eligibleOptions.some((item) => item.targetId === picked);
	if (explicitTargetOffline) {
		const single = eligibleOptions.length === 1 ? eligibleOptions[0] : undefined;
		const empty = eligibleOptions.length === 0;
		return {
			activeBadge: single?.badge === "takeover" || single?.badge === "busy" ? single.badge : null,
			canRefresh: true,
			canStart: single !== undefined || empty,
			effectiveTargetId: single?.targetId,
			hasUnsupportedOnlineTargets,
			kind: "idle_target_offline",
			options,
			selectDisabled: empty,
			selectValue: single !== undefined ? single.targetId : empty ? VOICE_ONLY_TARGET_VALUE : "",
		};
	}

	if (eligibleOptions.length === 0) {
		return {
			activeBadge: null,
			canRefresh: true,
			canStart: true,
			effectiveTargetId: undefined,
			hasUnsupportedOnlineTargets,
			kind: "empty_targets",
			options,
			selectDisabled: true,
			selectValue: VOICE_ONLY_TARGET_VALUE,
		};
	}

	if (picked === VOICE_ONLY_TARGET_VALUE) {
		return {
			activeBadge: null,
			canRefresh: true,
			canStart: true,
			effectiveTargetId: undefined,
			hasUnsupportedOnlineTargets: false,
			kind: "ready_selected",
			options,
			selectDisabled: false,
			selectValue: VOICE_ONLY_TARGET_VALUE,
		};
	}

	const matched =
		picked !== null && picked !== ""
			? eligibleOptions.find((item) => item.targetId === picked)
			: eligibleOptions.length === 1
				? eligibleOptions[0]
				: undefined;
	if (matched !== undefined) {
		return {
			activeBadge: matched.badge === "takeover" || matched.badge === "busy" ? matched.badge : null,
			canRefresh: true,
			canStart: true,
			effectiveTargetId: matched.targetId,
			hasUnsupportedOnlineTargets: false,
			kind: "ready_selected",
			options,
			selectDisabled: false,
			selectValue: matched.targetId,
		};
	}

	return {
		activeBadge: null,
		canRefresh: true,
		canStart: false,
		effectiveTargetId: undefined,
		hasUnsupportedOnlineTargets: false,
		kind: "ready_unselected",
		options,
		selectDisabled: false,
		selectValue: "",
	};
}

export function useRealtimeDeviceTargets(options: {
	readonly boundTargetId: string | undefined;
	readonly sessionActive: boolean;
}) {
	const queryClient = useQueryClient();
	const [selectedValue, setSelectedValue] = useState<string | null>(null);
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const pluginRow = useMemo(
		() => pluginsQuery.data?.find((item) => item.id === "device-control"),
		[pluginsQuery.data],
	);
	const pluginEnabled = isDeviceControlPluginEnabled(pluginRow);
	const snapshotQueryKey = useMemo(
		() =>
			[
				"plugin-rpc",
				DEVICE_SNAPSHOT_RPC,
				pluginRow?.enabled ?? 0,
				pluginRow?.status?.code ?? "",
				pluginRow?.status?.metrics?.nodes ?? 0,
				pluginRow?.status?.metrics?.targets ?? 0,
			] as const,
		[
			pluginRow?.enabled,
			pluginRow?.status?.code,
			pluginRow?.status?.metrics?.nodes,
			pluginRow?.status?.metrics?.targets,
		],
	);
	const snapshotQuery = useQuery({
		enabled: pluginEnabled,
		queryFn: async () =>
			deviceControlTargetSnapshotSchema.parse(
				await client.admin.plugins.rpc({
					input: {},
					method: DEVICE_SNAPSHOT_RPC,
					pluginId: "device-control",
				}),
			),
		queryKey: snapshotQueryKey,
		refetchInterval: REALTIME_TARGET_SNAPSHOT_POLL_MS,
		refetchOnMount: "always",
		retry: false,
	});
	const invalidateTargets = useCallback(async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() }),
			queryClient.invalidateQueries({ queryKey: ["plugin-rpc", DEVICE_SNAPSHOT_RPC] }),
		]);
	}, [queryClient]);
	const state = useMemo(
		() =>
			deriveRealtimeTargetSelectorState({
				boundTargetId: options.boundTargetId,
				pluginEnabled,
				pluginsLoading: pluginsQuery.isLoading,
				rpcError: snapshotQuery.isError,
				selectedValue,
				sessionActive: options.sessionActive,
				snapshot: snapshotQuery.data,
				snapshotLoading: snapshotQuery.isLoading,
			}),
		[
			options.boundTargetId,
			options.sessionActive,
			pluginEnabled,
			pluginsQuery.isLoading,
			selectedValue,
			snapshotQuery.data,
			snapshotQuery.isError,
			snapshotQuery.isLoading,
		],
	);
	return {
		invalidateTargets,
		refreshing: pluginsQuery.isFetching || snapshotQuery.isFetching,
		selectTarget: setSelectedValue,
		state,
	};
}
