"use client";

import { Link } from "@tanstack/react-router";
import { Plus, Server } from "lucide-react";
import type { AiProviderProfilePublic } from "@tsukaima/contracts";
import {
	Avatar,
	Button,
	EmptyState,
	ErrorState,
	Skeleton,
	StatusBadge,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { providerCardStatus } from "./model-routing-types";
import { providerKindLabel } from "./provider-draft";

export interface ProviderCardsGridProps {
	readonly profiles: readonly AiProviderProfilePublic[];
	readonly isLoading: boolean;
	readonly isError: boolean;
	readonly onRetry: () => void;
}

export function ProviderCardsGrid({
	profiles,
	isLoading,
	isError,
	onRetry,
}: ProviderCardsGridProps) {
	return (
		<section className="flex flex-col gap-2">
			<h2 className="text-base font-semibold text-ink">{m.settings_models_group_providers()}</h2>
			{isError ? (
				<div className="rounded-xl border border-border bg-card">
					<ErrorState
						variant="row"
						title={m.settings_ai_providers_error()}
						onRetry={onRetry}
					/>
				</div>
			) : isLoading ? (
				<Skeleton variant="tiles" count={3} />
			) : profiles.length === 0 ? (
				<div className="rounded-xl border border-border bg-card">
					<EmptyState
						icon={<Server aria-hidden="true" />}
						title={m.settings_models_group_providers()}
						description={m.settings_ai_providers_empty()}
						action={
							<Button
								variant="primary"
								size="sm"
								leadingIcon={<Plus aria-hidden="true" />}
								render={<Link to="/settings/models/providers/$providerId" params={{ providerId: "new" }} />}
							>
								{m.settings_ai_providers_add()}
							</Button>
						}
					/>
				</div>
			) : (
				<ul className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
					{profiles.map((profile) => {
						const name =
							profile.name !== undefined && profile.name.trim().length > 0
								? profile.name.trim()
								: providerKindLabel(profile.kind);
						const status = providerCardStatus(profile);
						return (
							<li key={profile.providerId}>
								<Link
									to="/settings/models/providers/$providerId"
									params={{ providerId: profile.providerId }}
									className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3.5 py-3 transition-colors duration-120 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
								>
									<Avatar shape="square" size={32} name={name} />
									<div className="min-w-0 flex-1">
										<div className="truncate text-sm font-semibold text-ink">{name}</div>
										<div className="truncate text-xs text-muted-foreground">{status.line}</div>
									</div>
									<StatusBadge state={status.state} label={status.badgeLabel} />
								</Link>
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
