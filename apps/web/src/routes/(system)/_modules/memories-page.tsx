"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ExternalLink, Pencil, Pin, RefreshCw, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MemoryRow, MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	PageHeader,
	SectionBand,
	Skeleton,
	TextLink,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDayHeading } from "../../(library)/_modules/media-helpers";
import { MemoriesToolbar } from "./memories-toolbar";
import { MemoryCompactDialog } from "./memory-compact-dialog";
import { MemoryEditModal } from "./memory-edit-modal";
import { MemoryRows } from "./memory-rows";
import { useMemoryMutations } from "./use-memory-mutations";

const PAGE_LIMIT = 100;
const ACTIVE_MEMORY_COUNT_LIMIT = 500;
const PENDING_MEMORY_COUNT_LIMIT = 99;

export function MemoriesPage({
	back,
	embedded = false,
	initialScope,
	initialStatus,
	onScopeChange,
	onStatusChange,
	projectFilter,
}: {
	back?: { readonly label: string; readonly onBack: () => void };
	embedded?: boolean;
	initialScope?: MemoryScope;
	initialStatus?: MemoryStatus;
	onScopeChange?: (scope: MemoryScope | undefined) => void;
	onStatusChange?: (status: MemoryStatus | undefined) => void;
	projectFilter?: { readonly onClear: () => void; readonly projectId: string };
} = {}) {
	const toast = useToast();
	const mutations = useMemoryMutations();
	const projectId = projectFilter?.projectId;

	const [scope, setScope] = useState<MemoryScope | "">(initialScope ?? "");
	const [kind, setKind] = useState("");
	const [status, setStatus] = useState<MemoryStatus | "">(initialStatus ?? "");
	useEffect(() => {
		setScope(initialScope ?? "");
		setStatus(initialStatus ?? "");
	}, [initialScope, initialStatus]);

	const [search, setSearch] = useState("");
	const [offset, setOffset] = useState(0);
	const [extraRows, setExtraRows] = useState<readonly MemoryRow[]>([]);
	const [loadingMore, setLoadingMore] = useState(false);

	const [compactOpen, setCompactOpen] = useState(false);
	const [compactConversationId, setCompactConversationId] = useState("");
	const [expireOpen, setExpireOpen] = useState(false);

	const [editing, setEditing] = useState<MemoryRow | undefined>();
	const [summary, setSummary] = useState("");
	const [content, setContent] = useState("");
	const [importance, setImportance] = useState(0.5);
	const [expiresAt, setExpiresAt] = useState("");

	const filters = useMemo(
		() => ({
			...(projectId === undefined ? {} : { projectId }),
			...(scope === "" ? {} : { scope }),
			...(kind === "" ? {} : { kind }),
			...(status === "" ? {} : { status }),
			...(search.trim() === "" ? {} : { query: search.trim() }),
			limit: PAGE_LIMIT,
		}),
		[kind, projectId, scope, search, status],
	);

	useEffect(() => {
		setOffset(0);
		setExtraRows([]);
	}, [filters]);

	const memoriesQuery = useQuery(orpc.admin.memory.list.queryOptions({ input: filters }));
	const activeCountQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { limit: ACTIVE_MEMORY_COUNT_LIMIT, status: "active" },
		}),
	);
	const pendingCountQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { limit: PENDING_MEMORY_COUNT_LIMIT + 1, status: "pending" },
		}),
	);
	const chatsQuery = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "active" } }));
	const usersQuery = useQuery(orpc.admin.users.list.queryOptions());

	const chatTitleBySessionId = useMemo(() => {
		const map = new Map<string, string>();
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) map.set(session.id, chat.title);
		}
		return map;
	}, [chatsQuery.data]);

	const userNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const user of usersQuery.data ?? []) {
			const name = user.preferredName?.trim() || user.displayName;
			if (name.length > 0) map.set(user.id, name);
		}
		return map;
	}, [usersQuery.data]);

	const sessionOptions = useMemo(() => {
		const options: { readonly id: string; readonly label: string }[] = [];
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) {
				options.push({
					id: session.id,
					label: session.title ? `${chat.title} · ${session.title}` : chat.title,
				});
			}
		}
		return options;
	}, [chatsQuery.data]);

	const allMemories = useMemo(() => {
		const firstPage = memoriesQuery.data ?? [];
		if (extraRows.length === 0) return firstPage;
		const seen = new Set(firstPage.map((row) => row.id));
		return [...firstPage, ...extraRows.filter((row) => !seen.has(row.id))];
	}, [extraRows, memoriesQuery.data]);

	const canLoadMore = (memoriesQuery.data?.length ?? 0) === PAGE_LIMIT;

	const loadMore = async () => {
		setLoadingMore(true);
		try {
			const nextOffset = offset + PAGE_LIMIT;
			const next = await client.admin.memory.list({ ...filters, offset: nextOffset });
			setOffset(nextOffset);
			setExtraRows((prev) => [...prev, ...next]);
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		} finally {
			setLoadingMore(false);
		}
	};

	const openEdit = (memory: MemoryRow) => {
		setEditing(memory);
		setSummary(memory.summary);
		setContent(memory.content);
		setImportance(memory.importance);
		setExpiresAt(memory.expiresAt ?? "");
	};

	const editDirty =
		editing !== undefined &&
		(summary !== editing.summary ||
			content !== editing.content ||
			importance !== editing.importance ||
			expiresAt !== (editing.expiresAt ?? ""));
	const editValid = Number.isFinite(importance) && importance >= 0 && importance <= 1;

	const handleSaveEdit = async (): Promise<boolean> => {
		if (editing === undefined || !editValid) return false;
		const ok = await mutations.saveEdit({
			id: editing.id,
			summary,
			content,
			importance,
			expiresAt,
		});
		if (ok) setEditing(undefined);
		return ok;
	};

	const renderRowActions = (memory: MemoryRow) => (
		<div className="flex shrink-0 items-center gap-1 touch:gap-2">
			{memory.status === "pending" ? (
				<>
					<Button size="sm" variant="accent" leadingIcon={<Check aria-hidden="true" />} disabled={mutations.disconnected} onClick={() => void mutations.handleApprove(memory)}>
						{m.library_memories_remember()}
					</Button>
					<Button size="sm" variant="secondary" disabled={mutations.disconnected} onClick={() => void mutations.handleReject(memory)}>
						{m.library_memories_dont_remember()}
					</Button>
					<IconButton size="sm" label={m.library_memories_edit()} icon={<Pencil aria-hidden="true" />} disabled={mutations.disconnected} onClick={() => openEdit(memory)} />
				</>
			) : (
				<>
					{memory.sourceConversationId ? (
						<IconButton size="sm" label={m.library_memories_open_source()} icon={<ExternalLink aria-hidden="true" />} render={<Link to="/chat/$sessionId" params={{ sessionId: memory.sourceConversationId }} />} />
					) : null}
					<IconButton size="sm" label={m.library_memories_edit()} icon={<Pencil aria-hidden="true" />} disabled={mutations.disconnected} onClick={() => openEdit(memory)} />
					<IconButton size="sm" label={memory.pinned ? m.library_memories_unpin() : m.library_memories_pin()} pressed={memory.pinned} icon={<Pin aria-hidden="true" />} disabled={mutations.disconnected} onClick={() => void mutations.handleTogglePin(memory)} />
					{memory.status !== "revoked" ? (
						<IconButton size="sm" label={m.library_memories_forget()} icon={<Trash2 aria-hidden="true" />} disabled={mutations.disconnected} onClick={() => void mutations.handleForget(memory)} />
					) : null}
				</>
			)}
		</div>
	);

	const pendingRows = useMemo(
		() => allMemories.filter((row) => row.status === "pending"),
		[allMemories],
	);
	const pinnedRows = useMemo(
		() => allMemories.filter((row) => row.status !== "pending" && row.pinned),
		[allMemories],
	);
	const dayGroups = useMemo(() => {
		const rest = allMemories.filter((row) => row.status !== "pending" && !row.pinned);
		const groups: { readonly key: string; readonly label: string; readonly items: MemoryRow[] }[] = [];
		const byKey = new Map<string, MemoryRow[]>();
		const now = new Date();
		for (const row of rest) {
			const label = formatDayHeading(row.createdAt, now);
			let bucket = byKey.get(label);
			if (!bucket) {
				bucket = [];
				byKey.set(label, bucket);
				groups.push({ key: label, label, items: bucket });
			}
			bucket.push(row);
		}
		return groups;
	}, [allMemories]);

	const hasFilters =
		scope !== "" || kind !== "" || status !== "" || search.trim() !== "" || projectId !== undefined;

	const headerActions: PageHeaderAction[] = [
		{
			id: "expire",
			label: m.library_memories_clear_expired(),
			icon: <RefreshCw aria-hidden="true" />,
			overflow: true,
			disabled: mutations.disconnected,
			onSelect: () => setExpireOpen(true),
		},
		{
			id: "compact",
			label: m.library_memories_compact_title(),
			icon: <RefreshCw aria-hidden="true" />,
			overflow: true,
			disabled: mutations.disconnected,
			onSelect: () => setCompactOpen(true),
		},
	];

	const activeBadgeCount = activeCountQuery.data?.length ?? 0;
	const activeBadgeLabel =
		activeBadgeCount >= ACTIVE_MEMORY_COUNT_LIMIT
			? `${ACTIVE_MEMORY_COUNT_LIMIT}+`
			: String(activeBadgeCount);
	const pendingRawCount = pendingCountQuery.data?.length ?? pendingRows.length;
	const pendingBadgeLabel =
		pendingRawCount > PENDING_MEMORY_COUNT_LIMIT
			? `${PENDING_MEMORY_COUNT_LIMIT}+`
			: String(pendingRawCount);

	const clearAllFilters = () => {
		setScope("");
		setKind("");
		setStatus("");
		setSearch("");
		onScopeChange?.(undefined);
		onStatusChange?.(undefined);
		projectFilter?.onClear();
	};

	const contentBody = (
		<>
			<MemoriesToolbar
				scope={scope}
				kind={kind}
				status={status}
				{...(projectFilter === undefined ? {} : { projectFilter })}
				onScopePick={(chipScope) => {
					setScope(chipScope ?? "");
					onScopeChange?.(chipScope);
				}}
				onKindChange={setKind}
				onStatusPick={(next) => {
					setStatus(next ?? "");
					onStatusChange?.(next);
				}}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				{memoriesQuery.isPending ? (
					<div className="p-6"><Skeleton variant="rows" count={6} /></div>
				) : memoriesQuery.isError ? (
					<div className="p-6">
						<ErrorState
							variant="block"
							title={m.library_memories_error_title()}
							description={errorMessage(memoriesQuery.error)}
							onRetry={() => void memoriesQuery.refetch()}
						/>
					</div>
				) : allMemories.length === 0 ? (
					<EmptyState
						title={m.memories_empty()}
						action={
							hasFilters ? (
								<Button variant="secondary" onClick={clearAllFilters}>
									{m.library_memories_clear_filters()}
								</Button>
							) : undefined
						}
					/>
				) : (
					<div className="flex flex-col pb-12">
						{pendingRows.length > 0 ? (
							<section>
								<SectionBand
									count={
										<TextLink
											disabled={mutations.disconnected}
											onClick={() => void mutations.handleRememberAll(pendingRows)}
										>
											{m.library_memories_remember_all()}
										</TextLink>
									}
								>
									{m.library_memories_group_pending()}
								</SectionBand>
								<MemoryRows memories={pendingRows} chatTitleBySessionId={chatTitleBySessionId} userNameById={userNameById} actions={renderRowActions} />
							</section>
						) : null}
						{pinnedRows.length > 0 ? (
							<section>
								<SectionBand>{m.library_memories_group_pinned()}</SectionBand>
								<MemoryRows memories={pinnedRows} chatTitleBySessionId={chatTitleBySessionId} userNameById={userNameById} actions={renderRowActions} />
							</section>
						) : null}
						{dayGroups.map((group) => (
							<section key={group.key}>
								<SectionBand>{group.label}</SectionBand>
								<MemoryRows memories={group.items} chatTitleBySessionId={chatTitleBySessionId} userNameById={userNameById} actions={renderRowActions} />
							</section>
						))}
						{canLoadMore ? (
							<div className="flex justify-center py-6">
								<Button variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
									{m.library_memories_load_more()}
								</Button>
							</div>
						) : null}
					</div>
				)}
			</div>

			<MemoryEditModal
				content={content}
				dirty={editDirty}
				editing={editing}
				expiresAt={expiresAt}
				importance={importance}
				saving={mutations.updatePending}
				summary={summary}
				valid={editValid}
				onClose={() => setEditing(undefined)}
				onContentChange={setContent}
				onExpiresAtChange={setExpiresAt}
				onImportanceChange={setImportance}
				onSave={handleSaveEdit}
				onSummaryChange={setSummary}
			/>

			<ConfirmDialog
				open={expireOpen}
				onOpenChange={setExpireOpen}
				title={m.library_memories_clear_expired_title()}
				description={m.memories_expire_confirm()}
				confirmLabel={m.library_memories_clear_expired_confirm()}
				loading={mutations.expirePending}
				onConfirm={mutations.runExpire}
			/>

			<MemoryCompactDialog
				open={compactOpen}
				onOpenChange={setCompactOpen}
				sessionId={compactConversationId}
				onSessionIdChange={setCompactConversationId}
				options={sessionOptions}
				pending={mutations.compactPending}
				disconnected={mutations.disconnected}
				onConfirm={() => {
					void mutations.runCompact(compactConversationId).then((ok) => {
						if (ok) {
							setCompactOpen(false);
							setCompactConversationId("");
						}
					});
				}}
			/>
		</>
	);

	if (embedded) return <div className="flex flex-col gap-4">{contentBody}</div>;

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
			<PageHeader
				title={m.library_memories_title()}
				{...(back === undefined ? {} : { back })}
				meta={[
					activeBadgeCount === 1
						? m.library_memories_meta_one({ pending: pendingBadgeLabel })
						: m.library_memories_meta({ count: activeBadgeLabel, pending: pendingBadgeLabel }),
				]}
				extra={
					<Input
						type="search"
						aria-label={m.library_memories_search_placeholder()}
						placeholder={m.library_memories_search_placeholder()}
						leadingIcon={<Search aria-hidden="true" />}
						value={search}
						onValueChange={setSearch}
						className="w-56 max-md:w-full"
					/>
				}
				actions={headerActions}
			/>
			{contentBody}
		</div>
	);
}

export function EmbeddedMemoriesPanel() {
	return <MemoriesPage embedded />;
}
