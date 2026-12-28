"use client";

import { useQuery } from "@tanstack/react-query";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EmptyState,
	ErrorState,
	KeyValue,
	Meter,
	Skeleton,
	StatusIcon,
	type KeyValueItem,
	type MeterSegment,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { ContextPanel } from "../context-panel";
import { SessionActions } from "./session-actions";

function formatTokens(value: number): string {
	if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}k`;
	return String(value);
}

export function OverviewTab({ sessionId }: { readonly sessionId: string }) {
	const stats = useQuery(
		orpc.admin.sessions.contextStats.queryOptions({ input: { sessionId } }),
	);
	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const policy = useQuery(
		orpc.admin.policies.get.queryOptions({ input: { conversationId: sessionId } }),
	);
	const bindings = useQuery(orpc.admin.personas.bindings.queryOptions());
	const personas = useQuery(orpc.admin.personas.list.queryOptions());
	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));
	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());

	const detail = session.data;
	const data = stats.data;
	const isExternal = detail?.chat.kind === "private" || detail?.chat.kind === "group";
	const channelConnected =
		diagnostics.data?.channels.some(
			(channel) => channel.id === detail?.channelId && channel.connected,
		) ?? false;

	const boundPersona = bindings.data?.find((b) => b.conversationId === sessionId);
	const fallbackPersonaName = data?.personaName?.trim();
	const personaName =
		personas.data?.find((p) => p.id === boundPersona?.personaId)?.name ??
		(fallbackPersonaName && fallbackPersonaName.length > 0 ? fallbackPersonaName : undefined) ??
		m.chats_behaviour_persona_inherit();

	const cachedChat = (chats.data ?? []).find((chat) =>
		chat.sessions.some((item) => item.id === sessionId),
	);
	const receivingTitle = cachedChat?.sessions.find((item) => item.isReceiving)?.title;

	const activeModel = policy.data?.policy.model;
	const activeThinking = policy.data?.policy.thinking;
	const modelText = activeModel
		? `${activeModel.modelId}${activeThinking ? ` · ${activeThinking}` : ""}`
		: data?.model?.modelId
			? `${data.model.modelId}${activeThinking ? ` · ${activeThinking}` : ""}`
			: m.chats_behaviour_following_default();

	const windowTokens = data?.contextWindow ?? null;
	const usedTokens = data?.usedTokens ?? 0;
	const percent =
		data !== undefined && data !== null && windowTokens !== null && windowTokens > 0
			? Math.min(100, Math.round(data.usedPercent))
			: null;
	const autocompactAt =
		data?.autocompact.enabled && windowTokens !== null && windowTokens > 0
			? Math.max(0, windowTokens - data.autocompact.bufferTokens)
			: null;

	const segments: MeterSegment[] = data
		? [
				{
					id: "messages",
					label: m.chats_context_legend_messages(),
					value: data.categories.messagesTokens,
					formattedValue: formatTokens(data.categories.messagesTokens),
					tone: 1,
				},
				{
					id: "tools",
					label: m.chats_context_legend_tools(),
					value: data.categories.toolsTokens,
					formattedValue: formatTokens(data.categories.toolsTokens),
					tone: 2,
				},
				{
					id: "persona",
					label: m.chats_context_legend_persona(),
					value: data.categories.personaTokens + data.categories.policyTokens,
					formattedValue: formatTokens(
						data.categories.personaTokens + data.categories.policyTokens,
					),
					tone: 3,
				},
				{
					id: "memories",
					label: m.chats_context_legend_memories(),
					value: data.categories.memoriesTokens,
					formattedValue: formatTokens(data.categories.memoriesTokens),
					tone: 4,
				},
				{
					id: "other",
					label: m.chats_context_legend_other(),
					value: data.categories.otherSystemTokens + data.categories.turnContextTokens,
					formattedValue: formatTokens(
						data.categories.otherSystemTokens + data.categories.turnContextTokens,
					),
					tone: 5,
				},
			]
		: [];

	const facts: KeyValueItem[] = [
		{ id: "model", label: m.chats_fact_model(), value: modelText },
		{ id: "persona", label: m.chats_fact_persona(), value: personaName },
		...(isExternal && receivingTitle
			? [{ id: "receiving", label: m.chats_fact_receiving(), value: receivingTitle }]
			: []),
		...(isExternal
			? [
					{
						id: "connection",
						label: m.chats_fact_connection(),
						value: (
							<span className="inline-flex items-center gap-1">
								<StatusIcon state={channelConnected ? "on" : "bad"} size={14} aria-hidden />
								<span>{channelConnected ? m.chats_connected() : m.chats_disconnected()}</span>
							</span>
						),
					},
				]
			: []),
	];

	return (
		<div className="space-y-4 p-4">
			{stats.isPending ? (
				<Skeleton variant="text" count={3} />
			) : stats.isError ? (
				<ErrorState
					variant="row"
					title={stats.error.message}
					onRetry={() => void stats.refetch()}
				/>
			) : !data ? (
				<EmptyState title={m.context_empty()} />
			) : (
				<section className="space-y-2.5">
					<div className="flex items-baseline justify-between gap-2 text-sm">
						<span className="font-semibold text-ink tabular-nums">
							{percent !== null
								? m.chats_context_used({ percent })
								: formatTokens(usedTokens)}
						</span>
						<span className="text-xs text-muted-foreground tabular-nums">
							{windowTokens !== null
								? `${formatTokens(usedTokens)} / ${formatTokens(windowTokens)}`
								: m.context_window_unknown()}
						</span>
					</div>
					{windowTokens !== null ? (
						<Meter
							hideLabel
							legendLayout="rows"
							label={m.chats_context_used({ percent: percent ?? 0 })}
							segments={segments}
							max={windowTokens}
							size={8}
						/>
					) : null}
					{autocompactAt !== null ? (
						<p className="text-xs text-muted-foreground">
							{m.chats_context_autocompact_at({ tokens: formatTokens(autocompactAt) })}
						</p>
					) : null}
					<Disclosure>
						<DisclosureTrigger className="h-auto p-0 text-xs font-medium text-accent-ink hover:underline">
							{m.chats_context_details()}
						</DisclosureTrigger>
						<DisclosurePanel className="mt-2 -mx-4 border-t border-border">
							<ContextPanel embedded enabled sessionId={sessionId} />
						</DisclosurePanel>
					</Disclosure>
				</section>
			)}

			<div className="border-t border-border pt-2">
				<KeyValue items={facts} />
			</div>

			<SessionActions sessionId={sessionId} />
		</div>
	);
}
