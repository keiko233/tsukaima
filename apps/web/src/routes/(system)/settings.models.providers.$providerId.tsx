import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Button, EmptyState, ErrorState, PageHeader, Skeleton } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	ProviderDetailView,
	profileToPersistedInput,
} from "./_modules/provider-detail-view";

function SettingsProviderPage() {
	const { providerId } = Route.useParams();
	const isNew = providerId === "new";
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();

	const providersQuery = useQuery(orpc.admin.aiProviders.list.queryOptions());

	const invalidateAll = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.aiProviders.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.settings.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.modelRouting.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.key() }),
		]);
	};

	const upsert = useMutation(
		orpc.admin.aiProviders.upsert.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await invalidateAll();
			},
		}),
	);

	const remove = useMutation(
		orpc.admin.aiProviders.delete.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await invalidateAll();
				void navigate({ replace: true, to: "/settings/models" });
			},
		}),
	);

	const discover = useMutation(orpc.admin.aiProviders.discoverModels.mutationOptions());

	const goBack = () => void navigate({ to: "/settings/models" });

	if (!isNew && providersQuery.isLoading) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.settings_models_group_providers()}
					back={{ label: m.settings_back_to_models(), onBack: goBack }}
				/>
				<div className="mx-auto w-full max-w-form px-6 py-5 max-md:px-4">
					<Skeleton variant="form" count={5} />
				</div>
			</div>
		);
	}

	if (!isNew && providersQuery.isError) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.settings_models_group_providers()}
					back={{ label: m.settings_back_to_models(), onBack: goBack }}
				/>
				<div className="mx-auto w-full max-w-form px-6 py-5 max-md:px-4">
					<div className="rounded-xl border border-border bg-card">
						<ErrorState
							variant="block"
							title={m.settings_ai_providers_error()}
							onRetry={() => void providersQuery.refetch()}
						/>
					</div>
				</div>
			</div>
		);
	}

	const profile = isNew
		? undefined
		: (providersQuery.data ?? []).find((item) => item.providerId === providerId);

	if (!isNew && profile === undefined) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.settings_provider_not_found()}
					back={{ label: m.settings_back_to_models(), onBack: goBack }}
				/>
				<div className="mx-auto w-full max-w-form px-6 py-5 max-md:px-4">
					<EmptyState
						title={m.settings_provider_not_found()}
						description={m.settings_provider_not_found_desc()}
						action={
							<Button variant="secondary" render={<Link to="/settings/models" />}>
								{m.settings_back_to_models()}
							</Button>
						}
					/>
				</div>
			</div>
		);
	}

	return (
		<ProviderDetailView
			key={isNew ? "new" : profile?.providerId}
			isNew={isNew}
			profile={profile}
			busy={upsert.isPending || remove.isPending}
			onBack={goBack}
			onToggleEnabled={async (enabled) => {
				if (profile === undefined) return;
				// Sends only the persisted profile with `enabled` flipped and omits `apiKey` (P-SE-08).
				await upsert.mutateAsync({ profile: profileToPersistedInput(profile, enabled) });
			}}
			onDiscover={(input) => discover.mutateAsync(input)}
			onSave={async (input) => {
				try {
					const saved = await upsert.mutateAsync(input);
					if (isNew) {
						void navigate({
							replace: true,
							to: "/settings/models/providers/$providerId",
							params: { providerId: saved.providerId },
						});
					}
					return true;
				} catch {
					return false;
				}
			}}
			onDelete={async () => {
				if (profile === undefined) return;
				await remove.mutateAsync({ id: profile.providerId });
			}}
		/>
	);
}

export const Route = createFileRoute("/(system)/settings/models/providers/$providerId")({
	component: SettingsProviderPage,
});
