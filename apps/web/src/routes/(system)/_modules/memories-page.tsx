"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pin, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MemoryRow, MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Input } from "@tsukaima/ui/components/motion/input";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { Modal, ModalActions } from "../../_modules/ui/modal";
import { NumberField } from "../../_modules/ui/number-field";
import { ProjectFilterChip } from "./memories-project-filter";
import { MemoryRows } from "./memory-rows";
import { SystemPage } from "./page-header";

const SCOPES: readonly MemoryScope[] = [
	"global",
	"persona",
	"user",
	"conversation",
	"project",
	"ephemeral",
];
const KINDS = [
	"fact",
	"summary",
	"setting",
	"person",
	"preference",
	"style",
	"glossary",
	"todo",
	"event",
	"relationship",
	"observation",
] as const;
const STATUSES: readonly MemoryStatus[] = ["active", "pending", "rejected", "expired", "revoked"];

const fieldClass =
	"h-8 w-full rounded-sm border border-line2 bg-transparent px-2 text-[12px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
const textareaClass =
	"min-h-16 w-full rounded-sm border border-line2 bg-transparent px-2 py-1.5 text-[12px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

function FilterSelect({
	label,
	onChange,
	options,
	value,
}: {
	label: string;
	onChange: (value: string) => void;
	options: readonly { readonly label: string; readonly value: string }[];
	value: string;
}) {
	return (
		<EditorialSelect value={value} onValueChange={onChange}>
			<EditorialSelectTrigger aria-label={label} variant="field">
				<EditorialSelectValue />
			</EditorialSelectTrigger>
			<EditorialSelectContent>
				{options.map((option) => (
					<EditorialSelectItem key={option.value} value={option.value} label={option.label}>
						{option.label}
					</EditorialSelectItem>
				))}
			</EditorialSelectContent>
		</EditorialSelect>
	);
}

export function MemoriesPage({
	embedded = false,
	initialScope,
	initialStatus,
	projectFilter,
}: {
	embedded?: boolean;
	initialScope?: MemoryScope;
	initialStatus?: MemoryStatus;
	projectFilter?: {
		readonly onClear: () => void;
		readonly projectId: string;
	};
} = {}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const projectId = projectFilter?.projectId;
	const [scope, setScope] = useState<MemoryScope | "">(initialScope ?? "");
	const [kind, setKind] = useState("");
	const [status, setStatus] = useState<MemoryStatus | "">(initialStatus ?? "");
	useEffect(() => {
		setScope(initialScope ?? "");
		setStatus(initialStatus ?? "");
	}, [initialScope, initialStatus]);
	const [search, setSearch] = useState("");
	const [compactConversationId, setCompactConversationId] = useState("");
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
			limit: 200,
		}),
		[kind, projectId, scope, search, status],
	);
	const memories = useQuery(orpc.admin.memory.list.queryOptions({ input: filters }));

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.memory.key() });
	};
	const action = useMutation(
		orpc.admin.memory.approve.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.memories_approved());
				await invalidate();
			},
		}),
	);
	const reject = useMutation(
		orpc.admin.memory.reject.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.memories_rejected());
				await invalidate();
			},
		}),
	);
	const revoke = useMutation(
		orpc.admin.memory.revoke.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.memories_revoked());
				await invalidate();
			},
		}),
	);
	const pin = useMutation(
		orpc.admin.memory.pin.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.memories_pin_updated());
				await invalidate();
			},
		}),
	);
	const update = useMutation(
		orpc.admin.memory.update.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.memories_updated());
				setEditing(undefined);
				await invalidate();
			},
		}),
	);
	const expire = useMutation(
		orpc.admin.memory.expire.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ expired }) => {
				toast.success(m.memories_expired({ count: expired }));
				await invalidate();
			},
		}),
	);
	const compact = useMutation(
		orpc.admin.memory.compact.mutationOptions({
			onError: (error) =>
				toast.error(m.memories_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				toast.success(result.created ? m.memories_compacted() : m.memories_nothing_to_compact());
				await invalidate();
			},
		}),
	);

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
	const saveEdit = () => {
		if (editing === undefined) return;
		update.mutate({
			content,
			expiresAt: expiresAt.trim() === "" ? null : expiresAt,
			id: editing.id,
			importance,
			summary,
		});
	};

	const body = (
		<>
			<section className="flex flex-col gap-3">
				<header>
					<h2 className="text-sm font-semibold text-ink">{m.memories_list_title()}</h2>
				</header>
				<div className="grid gap-2 lg:grid-cols-4">
					<Input
						aria-label={m.memories_search_placeholder()}
						placeholder={m.memories_search_placeholder()}
						value={search}
						onChange={setSearch}
						leftIcon={<Search />}
					/>
					<FilterSelect
						label={m.memories_filter_scope()}
						options={[
							{ label: m.memories_filter_all_scopes(), value: "" },
							...SCOPES.map((value) => ({ label: m.memories_scope({ scope: value }), value })),
						]}
						value={scope}
						onChange={(value) => setScope(value as MemoryScope | "")}
					/>
					<FilterSelect
						label={m.memories_filter_kind()}
						options={[
							{ label: m.memories_filter_all_kinds(), value: "" },
							...KINDS.map((value) => ({ label: m.memories_kind({ kind: value }), value })),
						]}
						value={kind}
						onChange={setKind}
					/>
					<FilterSelect
						label={m.memories_filter_status()}
						options={[
							{ label: m.memories_filter_all_statuses(), value: "" },
							...STATUSES.map((value) => ({ label: m.memories_status({ status: value }), value })),
						]}
						value={status}
						onChange={(value) => setStatus(value as MemoryStatus | "")}
					/>
				</div>
				{projectFilter === undefined ? null : (
					<div className="flex flex-wrap items-center gap-2">
						<ProjectFilterChip projectId={projectFilter.projectId} onClear={projectFilter.onClear} />
					</div>
				)}
				<div className="flex flex-wrap items-end gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={expire.isPending}
						onClick={() => expire.mutate(undefined)}
					>
						<RefreshCw className="size-3.5" />
						{m.memories_run_expiry()}
					</Button>
					<div className="flex flex-1 flex-wrap items-center gap-2">
						<Input
							aria-label={m.memories_compact_conversation()}
							placeholder={m.memories_compact_conversation()}
							value={compactConversationId}
							onChange={setCompactConversationId}
							classNames={{ field: "h-8 min-w-52", root: "max-w-sm gap-0" }}
						/>
						<Button
							variant="outline"
							size="sm"
							disabled={compact.isPending || compactConversationId.trim() === ""}
							onClick={() => compact.mutate({ conversationId: compactConversationId.trim() })}
						>
							{m.memories_compact()}
						</Button>
					</div>
				</div>
				{memories.isPending ? (
					<p className="text-sm text-muted-foreground">{m.loading()}</p>
				) : memories.isError ? (
					<p className="text-sm text-destructive">{errorMessage(memories.error)}</p>
				) : (
					<MemoryRows
						actions={(memory) => (
							<>
								{memory.status === "pending" ? (
									<>
										<Button
											size="sm"
											variant="ghost"
											disabled={action.isPending || reject.isPending}
											onClick={() => action.mutate({ id: memory.id })}
										>
											<Check className="size-3.5" />
											{m.memories_approve()}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											disabled={action.isPending || reject.isPending}
											onClick={() => reject.mutate({ id: memory.id })}
										>
											<X className="size-3.5" />
											{m.memories_reject()}
										</Button>
									</>
								) : null}
								<Button size="sm" variant="ghost" onClick={() => openEdit(memory)}>
									{m.memories_edit()}
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={pin.isPending}
									onClick={() => pin.mutate({ id: memory.id, pinned: !memory.pinned })}
								>
									<Pin className="size-3.5" />
									{memory.pinned ? m.memories_unpin() : m.memories_pin()}
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={memory.status === "revoked" || revoke.isPending}
									onClick={() => revoke.mutate({ id: memory.id })}
								>
									<Trash2 className="size-3.5" />
									{m.memories_revoke()}
								</Button>
							</>
						)}
						emptyLabel={m.memories_empty()}
						memories={memories.data}
					/>
				)}
			</section>
			<Modal
				open={editing !== undefined}
				onOpenChange={(open) => {
					if (!open) setEditing(undefined);
				}}
				title={m.memories_edit_title()}
				description={m.memories_edit_description()}
				className="max-w-xl"
			>
				<div className="flex flex-col gap-3">
					<label className="flex flex-col gap-1.5 text-xs font-medium">
						<span>{m.memories_field_summary()}</span>
						<textarea
							className={textareaClass}
							value={summary}
							onChange={(event) => setSummary(event.target.value)}
						/>
					</label>
					<label className="flex flex-col gap-1.5 text-xs font-medium">
						<span>{m.memories_field_content()}</span>
						<textarea
							className={textareaClass}
							value={content}
							onChange={(event) => setContent(event.target.value)}
						/>
					</label>
					<div className="grid gap-3 sm:grid-cols-2">
						<label className="flex flex-col gap-1.5 text-xs font-medium">
							<span>{m.memories_field_importance()}</span>
							<NumberField
								className={fieldClass}
								id="memory-importance"
								invalid={!editValid}
								min={0}
								max={1}
								step={0.05}
								value={importance}
								onChange={setImportance}
							/>
						</label>
						<label className="flex flex-col gap-1.5 text-xs font-medium">
							<span>{m.memories_field_expires()}</span>
							<input
								type="datetime-local"
								className={fieldClass}
								value={expiresAt === "" ? "" : expiresAt.slice(0, 16)}
								onChange={(event) =>
									setExpiresAt(
										event.target.value === "" ? "" : new Date(event.target.value).toISOString(),
									)
								}
							/>
						</label>
					</div>
					<ModalActions>
						<Button variant="ghost" onClick={() => setEditing(undefined)}>
							{m.cancel()}
						</Button>
						<Button disabled={!editDirty || !editValid || update.isPending} onClick={saveEdit}>
							{m.save()}
						</Button>
					</ModalActions>
				</div>
			</Modal>
		</>
	);

	if (embedded) return <div className="flex flex-col gap-4">{body}</div>;
	return (
		<SystemPage description={m.memories_description()} title={m.nav_memories()}>
			{body}
		</SystemPage>
	);
}

export function EmbeddedMemoriesPanel() {
	return <MemoriesPage embedded />;
}
