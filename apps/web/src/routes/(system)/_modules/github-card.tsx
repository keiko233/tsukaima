"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LogIn, LogOut } from "lucide-react";
import { Button } from "@tsukaima/ui/components/motion/button";
import { EditorialGroup, PreferenceRow } from "@tsukaima/ui";
import { orpc, type GitHubLoginStart, type GitHubRun, type GitHubStatus } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { InlineError } from "../../_modules/shell/primitives";

function loginRow(control: ReactNode, hint?: ReactNode) {
	return (
		<PreferenceRow
			className="text-[13px] text-ink"
			label={m.github_title()}
			{...(hint == null ? {} : { hint })}
		>
			<div className="flex items-center justify-end gap-2">{control}</div>
		</PreferenceRow>
	);
}

function LoginSection({ status }: { readonly status: GitHubStatus }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [device, setDevice] = useState<GitHubLoginStart | null>(null);
	const handled = useRef<string | undefined>(undefined);

	const start = useMutation(
		orpc.admin.github.loginStart.mutationOptions({
			onError: (error) =>
				toast.error(m.github_login_failed(), { description: errorMessage(error) }),
			onSuccess: (result) => {
				handled.current = undefined;
				setDevice(result);
			},
		}),
	);
	const poll = useQuery({
		...orpc.admin.github.loginPoll.queryOptions(),
		enabled: device !== null,
		refetchOnWindowFocus: false,
		refetchInterval: (query) => {
			if (device === null) return false;
			const current = query.state.data?.status;
			return current === "authorized" ||
				current === "expired" ||
				current === "failed" ||
				current === "idle"
				? false
				: 3_000;
		},
	});
	const pollStatus = poll.data?.status;
	useEffect(() => {
		if (pollStatus === undefined || handled.current === poll.data?.status) return;
		if (pollStatus === "authorized") {
			handled.current = pollStatus;
			toast.success(m.github_login_success());
			setDevice(null);
			void queryClient.invalidateQueries({ queryKey: orpc.admin.github.key() });
			return;
		}
		if (pollStatus === "expired" || pollStatus === "failed" || pollStatus === "idle") {
			handled.current = pollStatus;
			toast.error(
				pollStatus === "expired"
					? m.github_login_expired()
					: (poll.data?.message ?? m.github_login_failed()),
			);
			setDevice(null);
		}
	}, [poll.data?.message, pollStatus, queryClient, toast]);

	const logout = useMutation(
		orpc.admin.github.logout.mutationOptions({
			onError: (error) =>
				toast.error(m.github_logout_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.github_logged_out());
				setDevice(null);
				await queryClient.invalidateQueries({ queryKey: orpc.admin.github.key() });
			},
		}),
	);

	if (!status.available) {
		return loginRow(<span className="text-xs text-amber">{m.github_cli_missing()}</span>);
	}

	if (status.configured && status.login !== null) {
		const meta = [
			`${status.host}${status.gitProtocol === null ? "" : ` · ${status.gitProtocol}`}`,
			status.scopes.length === 0 ? null : `${m.github_scopes()}: ${status.scopes.join(", ")}`,
		]
			.filter((part) => part !== null)
			.join(" · ");
		return (
			<>
				<PreferenceRow
					className="text-[13px] text-ink"
					label={`${m.github_login_signed_in()} ${status.login}`}
					hint={<span className="font-mono tabular-nums">{meta}</span>}
				>
					<div className="flex justify-end">
						<Button
							leadingIcon={<LogOut />}
							loading={logout.isPending}
							size="sm"
							variant="outline"
							onClick={() => logout.mutate()}
						>
							{m.github_logout()}
						</Button>
					</div>
				</PreferenceRow>
				{status.error === null ? null : (
					<p className="px-4 py-3 text-xs text-terra">{status.error}</p>
				)}
			</>
		);
	}

	if (device !== null) {
		return (
			<PreferenceRow
				align="start"
				className="text-[13px] text-ink"
				label={m.github_login_code_hint()}
				hint={m.github_login_waiting()}
			>
				<div className="flex flex-col items-end gap-1">
					<code className="font-mono text-sm font-semibold tabular-nums">{device.userCode}</code>
					<a
						className="font-mono text-xs text-accent-ink underline underline-offset-4"
						href={device.verificationUri}
						rel="noreferrer"
						target="_blank"
					>
						{device.verificationUri}
					</a>
				</div>
			</PreferenceRow>
		);
	}

	return loginRow(
		<Button
			leadingIcon={<LogIn />}
			loading={start.isPending}
			size="sm"
			variant="primary"
			onClick={() => start.mutate()}
		>
			{m.github_login_start()}
		</Button>,
		m.github_login_help(),
	);
}

export function GitHubCard() {
	const status = useQuery({
		...orpc.admin.github.status.queryOptions(),
		staleTime: 15_000,
	});
	return (
		<EditorialGroup framed title={m.github_title()}>
			{status.isError ? (
				<div className="px-4 py-3">
					<InlineError
						message={`${m.github_load_failed()}: ${status.error.message}`}
						onRetry={() => void status.refetch()}
						retryLabel={m.retry()}
					/>
				</div>
			) : status.data === undefined ? (
				<p className="px-4 py-3 text-xs text-muted-foreground">{m.loading()}</p>
			) : (
				<LoginSection status={status.data} />
			)}
		</EditorialGroup>
	);
}

function runTone(run: GitHubRun): string {
	if (run.conclusion === "success") return "text-muted-foreground";
	if (run.conclusion === null) return "text-amber";
	return "text-terra";
}

export function GitHubActivityCard() {
	const status = useQuery({
		...orpc.admin.github.status.queryOptions(),
		staleTime: 30_000,
	});
	const enabled = status.data?.configured === true;
	const runs = useQuery({
		...orpc.admin.github.runs.queryOptions({ input: {} }),
		enabled,
		staleTime: 60_000,
	});
	const pulls = useQuery({
		...orpc.admin.github.pulls.queryOptions(),
		enabled,
		staleTime: 60_000,
	});
	if (!enabled) return null;

	return (
		<div className="space-y-7">
				<EditorialGroup framed title={m.github_runs()}>
					{runs.isError ? (
						<div className="px-4 py-3">
							<InlineError
								message={`${m.github_load_failed()}: ${runs.error.message}`}
								onRetry={() => void runs.refetch()}
								retryLabel={m.retry()}
							/>
						</div>
					) : runs.data === undefined ? (
						<p className="px-4 py-3 text-xs text-muted-foreground">{m.loading()}</p>
					) : runs.data.length === 0 ? (
						<p className="px-4 py-3 text-xs text-muted-foreground">{m.github_runs_empty()}</p>
					) : (
						<div className="overflow-x-auto px-4">
							<table aria-label={m.github_runs()} className="w-full text-xs">
								<thead className="border-b border-border text-muted-foreground">
									<tr>
										<th scope="col" className="py-2 pe-4 text-start font-medium">
											{m.github_runs()}
										</th>
										<th scope="col" className="py-2 pe-4 text-start font-medium">
											{m.request_status()}
										</th>
										<th scope="col" className="py-2 text-start font-medium">
											{m.upgrade_commit()}
										</th>
									</tr>
								</thead>
								<tbody className="divide-y divide-border">
									{runs.data.map((run) => (
										<tr key={run.id}>
											<td className="py-2 pe-4">
												<a
													className="font-medium underline-offset-4 hover:underline"
													href={run.url}
													rel="noreferrer"
													target="_blank"
												>
													{run.name}
												</a>
											</td>
											<td className={`py-2 pe-4 font-mono tabular-nums ${runTone(run)}`}>
												{run.conclusion ?? run.status}
											</td>
											<td className="py-2 font-mono tabular-nums text-muted-foreground">
												{run.headSha.slice(0, 7)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
				</EditorialGroup>
				<EditorialGroup framed title={m.github_pulls()}>
					{pulls.isError ? (
						<div className="px-4 py-3">
							<InlineError
								message={`${m.github_load_failed()}: ${pulls.error.message}`}
								onRetry={() => void pulls.refetch()}
								retryLabel={m.retry()}
							/>
						</div>
					) : pulls.data === undefined ? (
						<p className="px-4 py-3 text-xs text-muted-foreground">{m.loading()}</p>
					) : pulls.data.length === 0 ? (
						<p className="px-4 py-3 text-xs text-muted-foreground">{m.github_pulls_empty()}</p>
					) : (
						<ul className="divide-y divide-border px-4">
							{pulls.data.map((pull) => (
								<li
									key={pull.number}
									className="flex flex-wrap items-center gap-2 py-2 text-[13px]"
								>
									<span className="font-mono text-xs tabular-nums text-muted-foreground">
										#{pull.number}
									</span>
									<a
										className="truncate font-medium text-foreground underline-offset-4 hover:underline"
										href={pull.url}
										rel="noreferrer"
										target="_blank"
									>
										{pull.title}
									</a>
									<span className="ml-auto text-xs text-muted-foreground">
										{pull.head} → {pull.base}
									</span>
								</li>
							))}
						</ul>
					)}
				</EditorialGroup>
		</div>
	);
}
