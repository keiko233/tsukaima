"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLine, ArrowUpFromLine, Download, RefreshCw, Rocket } from "lucide-react";
import { useCallback, useState } from "react";
import {
	Button,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	Field,
	Input,
	KeyValue,
	SettingsGroup,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { orpc, type RepositoryStatus } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { runningTasksWarning } from "./system-format";

function RepositoryRows({ status }: { readonly status: RepositoryStatus }) {
	const upstreamRemote = status.remotes.find((remote) => remote.name === status.upstream?.remote);
	const tags = status.tags
		.slice(0, 5)
		.map((tag) => tag.name)
		.join(", ");
	const dirty = [
		{ label: m.repository_staged(), value: status.dirty.staged },
		{ label: m.repository_modified(), value: status.dirty.modified },
		{ label: m.repository_untracked(), value: status.dirty.untracked },
		{ label: m.repository_conflicted(), value: status.dirty.conflicted },
	].filter((entry) => entry.value > 0);
	const items = [
		{ id: "version", label: m.repository_version(), value: status.version || "—", mono: true },
		{
			id: "branch",
			label: m.repository_branch(),
			value: status.branch ?? m.repository_detached(),
			mono: true,
		},
		{
			id: "upstream",
			label: m.repository_upstream(),
			value: status.upstream?.ref ?? m.repository_no_upstream(),
			mono: true,
		},
		{
			id: "commit",
			label: m.upgrade_commit(),
			value: <span title={status.head.commit}>{status.head.commit.slice(0, 12)}</span>,
			mono: true,
		},
		...(status.upstream === null
			? []
			: [
					{
						id: "ahead-behind",
						label: `${m.repository_ahead()} / ${m.repository_behind()}`,
						value: (
							<span className="inline-flex items-center gap-1.5">
								<ArrowUpFromLine className="size-3" /> {status.upstream.ahead}
								<ArrowDownToLine className="size-3" /> {status.upstream.behind}
							</span>
						),
						mono: true,
					},
				]),
		...(upstreamRemote === undefined
			? []
			: [
					{
						id: "remote",
						label: m.repository_remotes(),
						value: upstreamRemote.fetchUrl,
						mono: true,
					},
				]),
		{
			id: "tags",
			label: m.repository_tags(),
			value: tags.length === 0 ? m.repository_none() : tags,
		},
		...(status.pushed
			? []
			: [
					{
						id: "unpushed",
						label: m.repository_unpushed(),
						value: (
							<span className="text-warning">
								{status.upstream === null ? "—" : status.upstream.ahead}
							</span>
						),
					},
				]),
		...(dirty.length === 0
			? []
			: [
					{
						id: "dirty",
						label: m.repository_title(),
						value: (
							<span className="text-warning">
								{dirty.map((entry) => (
									<span key={entry.label} className="ms-3 first:ms-0">
										{entry.label} <span className="font-mono tabular-nums">{entry.value}</span>
									</span>
								))}
							</span>
						),
					},
				]),
	];
	return <KeyValue className="border-t-0 px-4 py-1" items={items} />;
}

function GitIdentitySection() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const identity = useQuery(orpc.admin.repository.identity.queryOptions());
	const [name, setName] = useState<string | null>(null);
	const [email, setEmail] = useState<string | null>(null);
	const save = useMutation(
		orpc.admin.repository.updateIdentity.mutationOptions({
			onError: (error) =>
				toast.error(m.repository_identity_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.repository_identity_saved());
				setName(null);
				setEmail(null);
				await queryClient.invalidateQueries({ queryKey: orpc.admin.repository.key() });
			},
		}),
	);
	const nameValue = name ?? identity.data?.name ?? "";
	const emailValue = email ?? identity.data?.email ?? "";
	const valid = nameValue.trim().length > 0 && /^[\w.+-]+@[\w.-]+$/u.test(emailValue.trim());
	const dirty =
		(name !== null && name !== (identity.data?.name ?? "")) ||
		(email !== null && email !== (identity.data?.email ?? ""));

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (!valid) return false;
		try {
			await save.mutateAsync({ email: emailValue.trim(), name: nameValue.trim() });
			return true;
		} catch {
			return false;
		}
	}, [emailValue, nameValue, save, valid]);

	const handleDiscard = useCallback(() => {
		setName(null);
		setEmail(null);
	}, []);

	useUnsavedChanges({
		dirty,
		name: m.settings_system_identity_unsaved(),
		count: dirty ? 1 : 0,
		save: handleSave,
		discard: handleDiscard,
	});

	return (
		<Disclosure className="border-t border-border px-4 py-2">
			<DisclosureTrigger className="text-sm font-medium text-ink-soft">
				{m.repository_identity()}
			</DisclosureTrigger>
			<DisclosurePanel>
				<div className="mt-2 flex flex-col gap-3 pb-2">
					<p className="text-xs text-muted-foreground">{m.repository_identity_help()}</p>
					{identity.isError ? (
						<ErrorState
							variant="row"
							title={m.repository_load_failed()}
							description={identity.error.message}
							onRetry={() => void identity.refetch()}
						/>
					) : (
						<>
							<div className="grid gap-3 sm:grid-cols-2">
								<Field label={m.repository_identity_name()}>
									<Input
										value={nameValue}
										disabled={disconnected || save.isPending}
										onValueChange={setName}
									/>
								</Field>
								<Field label={m.repository_identity_email()}>
									<Input
										type="email"
										value={emailValue}
										disabled={disconnected || save.isPending}
										onValueChange={setEmail}
									/>
								</Field>
							</div>
							<div className="flex justify-end">
								<Button
									variant="secondary"
									disabled={disconnected || !valid || !dirty}
									loading={save.isPending}
									size="sm"
									onClick={() => void handleSave()}
								>
									{m.repository_identity_save()}
								</Button>
							</div>
						</>
					)}
				</div>
			</DisclosurePanel>
		</Disclosure>
	);
}

async function invalidateRepository(queryClient: ReturnType<typeof useQueryClient>) {
	await Promise.all([
		queryClient.invalidateQueries({ queryKey: orpc.admin.repository.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.upgrade.key() }),
		queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() }),
	]);
}

export function RepositoryFetchButton() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const fetchRemote = useMutation(
		orpc.admin.repository.fetch.mutationOptions({
			onError: (error) =>
				toast.error(m.repository_fetch_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.repository_fetched());
				await invalidateRepository(queryClient);
			},
		}),
	);
	return (
		<Button
			disabled={disconnected}
			leadingIcon={<Download aria-hidden="true" />}
			loading={fetchRemote.isPending}
			size="sm"
			variant="secondary"
			onClick={() => fetchRemote.mutate({})}
		>
			{m.repository_fetch()}
		</Button>
	);
}

export function RepositoryStatusCard({
	showFetch = true,
	runningTaskCount = 0,
}: {
	readonly showFetch?: boolean;
	readonly runningTaskCount?: number;
} = {}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [pushOpen, setPushOpen] = useState(false);
	const [pullRestartOpen, setPullRestartOpen] = useState(false);
	const status = useQuery({
		...orpc.admin.repository.status.queryOptions(),
		staleTime: 15_000,
	});
	const restart = useQuery(orpc.admin.runtime.restartStatus.queryOptions());
	const invalidate = () => invalidateRepository(queryClient);

	const pull = useMutation(
		orpc.admin.repository.pull.mutationOptions({
			onError: (error) =>
				toast.error(m.repository_pull_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.repository_pulled());
				await invalidate();
			},
		}),
	);
	const pullAndRestart = useMutation({
		mutationFn: async () => {
			await orpc.admin.repository.pull.call({});
			return await orpc.admin.runtime.scheduleRestart.call({
				delaySeconds: 60,
				mode: "update",
				reason: "pull and upgrade restart requested from WebUI",
			});
		},
		onError: async (error) => {
			toast.error(m.repository_pull_and_restart_failed(), { description: errorMessage(error) });
			await invalidate();
		},
		onSuccess: async () => {
			setPullRestartOpen(false);
			toast.success(m.repository_pulled_and_restarting());
			await invalidate();
		},
	});
	const restartActive =
		restart.data?.status === "scheduled" || restart.data?.status === "executing";
	const push = useMutation(
		orpc.admin.repository.push.mutationOptions({
			onError: (error) =>
				toast.error(m.repository_push_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setPushOpen(false);
				toast.success(m.repository_pushed());
				await invalidate();
			},
		}),
	);
	const tasksWarn = runningTasksWarning(runningTaskCount);

	return (
		<div className="flex flex-col gap-3">
			<SettingsGroup title={m.repository_title()}>
				{status.isError ? (
					<ErrorState
						variant="row"
						title={m.repository_load_failed()}
						description={status.error.message}
						onRetry={() => void status.refetch()}
					/>
				) : status.data === undefined ? (
					<p className="px-4 py-3 text-xs text-muted-foreground">{m.loading()}</p>
				) : (
					<RepositoryRows status={status.data} />
				)}
				<GitIdentitySection />
			</SettingsGroup>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					disabled={status.isFetching}
					leadingIcon={
						<RefreshCw
							aria-hidden="true"
							className={status.isFetching ? "animate-spin" : undefined}
						/>
					}
					size="sm"
					variant="secondary"
					onClick={() => void status.refetch()}
				>
					{m.repository_refresh()}
				</Button>
				{showFetch && <RepositoryFetchButton />}
				<Button
					disabled={disconnected || pullAndRestart.isPending}
					leadingIcon={<ArrowDownToLine aria-hidden="true" />}
					loading={pull.isPending}
					size="sm"
					variant="secondary"
					onClick={() => pull.mutate({})}
				>
					{m.repository_pull()}
				</Button>
				<Button
					disabled={
						disconnected ||
						pull.isPending ||
						restartActive ||
						status.data?.branch === null ||
						status.data?.upstream === null
					}
					leadingIcon={<Rocket aria-hidden="true" />}
					loading={pullAndRestart.isPending}
					size="sm"
					variant="secondary"
					onClick={() => setPullRestartOpen(true)}
				>
					{m.repository_pull_and_restart()}
				</Button>
				<Button
					disabled={disconnected || status.data?.pushed === true || status.data?.branch === null}
					leadingIcon={<ArrowUpFromLine aria-hidden="true" />}
					loading={push.isPending}
					size="sm"
					variant="secondary"
					onClick={() => setPushOpen(true)}
				>
					{m.repository_push()}
				</Button>
			</div>

			<ConfirmDialog
				open={pullRestartOpen}
				onOpenChange={setPullRestartOpen}
				title={m.repository_pull_and_restart()}
				description={
					<>
						<span className="block">{m.repository_pull_and_restart_confirm()}</span>
						{tasksWarn === null ? null : (
							<span className="mt-2 block text-warning">{tasksWarn}</span>
						)}
					</>
				}
				confirmLabel={m.repository_pull_and_restart()}
				onConfirm={async () => {
					await pullAndRestart.mutateAsync();
				}}
			/>

			<ConfirmDialog
				open={pushOpen}
				onOpenChange={setPushOpen}
				title={m.settings_system_push_title()}
				description={
					<>
						<span className="block">{m.repository_push_confirm()}</span>
						{status.data?.branch ? (
							<span className="mt-2 block text-ink-soft">
								{m.settings_system_push_confirm_detail({
									remote: status.data.upstream?.remote ?? "origin",
									branch: status.data.branch,
									count: String(status.data.upstream?.ahead ?? 0),
								})}
							</span>
						) : null}
					</>
				}
				confirmLabel={m.settings_system_push_confirm_btn()}
				onConfirm={async () => {
					await push.mutateAsync({ confirm: true });
				}}
			/>
		</div>
	);
}
