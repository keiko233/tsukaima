"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { client, orpc, type PluginRow } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { pluginDisplayName } from "./plugin-groups";

/**
 * Shared mutation for enabling or disabling a plugin with an undo toast (P-PL-02, P-PL-13).
 * Uses `client.admin.plugins.setEnabled` directly inside the undo handler so undo still works
 * even if the originating row or view unmounts.
 */
export function usePluginToggle(
	plugin: Pick<PluginRow, "id" | "name"> & { readonly kind?: PluginRow["kind"] },
) {
	const toast = useToast();
	const queryClient = useQueryClient();

	return useMutation(
		orpc.admin.plugins.setEnabled.mutationOptions({
			onError: (error) =>
				toast.error(m.plugins_toggle_failed(), { description: errorMessage(error) }),
			onSuccess: async (_result, variables) => {
				await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
				await queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.key() });
				const previous = !variables.enabled;
				const displayName = pluginDisplayName(plugin);
				toast.show({
					title: variables.enabled
						? m.plugins_undo_enabled({ name: displayName })
						: m.plugins_undo_disabled({ name: displayName }),
					undo: async () => {
						try {
							await client.admin.plugins.setEnabled({
								enabled: previous,
								pluginId: variables.pluginId,
							});
							await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
							await queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.key() });
						} catch (error) {
							toast.error(m.plugins_toggle_failed(), { description: errorMessage(error) });
						}
					},
				});
			},
		}),
	);
}
