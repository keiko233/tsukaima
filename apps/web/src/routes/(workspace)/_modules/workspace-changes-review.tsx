"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, FileCode2, GitMerge } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { MessageSummary, WorkspaceProposalSummary } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	EmptyState,
	ErrorState,
	IconButton,
	SegmentedControl,
	Skeleton,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { hashContentChecksum, parseUnifiedDiff, type ParsedDiffLine } from "@/lib/workspace-diff";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { WorkspaceChangesFileList } from "./workspace-changes-file-list";
import { WorkspaceDiffViewer } from "./workspace-diff-viewer";
import {
	formatReviewCommentsMessage,
	hasOpenTopOverlay,
	loadReadChecksums,
	loadReviewComments,
	saveReadChecksums,
	saveReviewComments,
	type ProposalMergeRequest,
	type ReviewComment,
} from "./workspace-review-store";

export { hasOpenTopOverlay };

export function WorkspaceChangesReview({
	sessionId,
	selectedFile,
	onSelectFile,
	onBack,
	actionableProposal,
	isRunning,
	onApproveMerge,
	onSendComments,
}: {
	readonly sessionId: string;
	readonly selectedFile: string | undefined;
	readonly onSelectFile: (path: string | undefined) => void;
	readonly onBack: () => void;
	readonly actionableProposal: WorkspaceProposalSummary | undefined;
	readonly isRunning: boolean;
	readonly onApproveMerge: (request: ProposalMergeRequest) => void;
	readonly onSendComments: (text: string) => Promise<MessageSummary | undefined>;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const wide = useMediaQuery("(min-width: 1200px)");
	const compact = useMediaQuery("(max-width: 767px)");

	const [mode, setMode] = useState<"diff" | "code">("diff");
	const [layout, setLayout] = useState<"unified" | "split">("unified");
	const [sending, setSending] = useState(false);
	const sendingRef = useRef(false);
	const [comments, setComments] = useState<ReviewComment[]>(() => loadReviewComments(sessionId));
	const [readChecksums, setReadChecksums] = useState<Record<string, string>>(() =>
		loadReadChecksums(sessionId),
	);

	useEffect(() => {
		setComments(loadReviewComments(sessionId));
		setReadChecksums(loadReadChecksums(sessionId));
	}, [sessionId]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			const target = event.target as HTMLElement | null;
			if (
				target?.tagName === "TEXTAREA" ||
				target?.tagName === "INPUT" ||
				target?.tagName === "SELECT" ||
				target?.isContentEditable
			) {
				return;
			}
			// W2: Close only the top overlay; ignore Escape when a dialog/menu/popover sits above.
			if (hasOpenTopOverlay()) return;
			onBack();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onBack]);

	const proposalId = actionableProposal?.id;
	const status = useQuery({
		...orpc.admin.workspace.git.queryOptions({
			input: { sessionId, ...(proposalId ? { proposalId } : {}) },
		}),
		refetchInterval: 5_000,
	});
	const files = status.data?.files ?? [];
	const activePath =
		selectedFile && files.some((item) => item.path === selectedFile)
			? selectedFile
			: compact
				? undefined
				: files[0]?.path;
	const activeEntry = files.find((item) => item.path === activePath);

	const fileQuery = useQuery({
		...orpc.admin.workspace.git.queryOptions({
			input: { path: activePath ?? "", sessionId, ...(proposalId ? { proposalId } : {}) },
		}),
		enabled: activePath !== undefined,
		refetchInterval: 5_000,
	});

	const fileData = fileQuery.data?.file;
	const isUntracked = activeEntry?.status.trim() === "??";
	const effectiveMode: "diff" | "code" = isUntracked ? "code" : mode;
	const rawDiff = fileData?.diff ?? "";
	const rawCode = fileData?.code ?? null;
	const parsed = useMemo(() => parseUnifiedDiff(rawDiff), [rawDiff]);
	const diffBodyLines = useMemo(
		() => parsed.lines.filter((line) => line.kind !== "meta"),
		[parsed.lines],
	);
	const hasKnownHeaderStats =
		(activeEntry?.additions !== undefined && activeEntry?.deletions !== undefined) ||
		diffBodyLines.some((line) => line.kind === "hunk");
	const headerAdditions = activeEntry?.additions ?? parsed.stats.additions;
	const headerDeletions = activeEntry?.deletions ?? parsed.stats.deletions;

	const contentChecksum = useMemo(
		() => hashContentChecksum(effectiveMode === "code" ? (rawCode ?? "") : rawDiff),
		[effectiveMode, rawCode, rawDiff],
	);
	const isActiveRead = activePath !== undefined && readChecksums[activePath] === contentChecksum;

	const codeLines = useMemo<ParsedDiffLine[]>(() => {
		if (rawCode === null) return [];
		return rawCode.split(/\r?\n/u).map((text, index) => ({
			id: `code-${index}`,
			kind: "context",
			newLine: index + 1,
			oldLine: null,
			text,
		}));
	}, [rawCode]);

	const commentCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const comment of comments) {
			counts.set(comment.path, (counts.get(comment.path) ?? 0) + 1);
		}
		return counts;
	}, [comments]);

	const updateComments = (updater: (current: ReviewComment[]) => ReviewComment[]) => {
		setComments((current) => {
			const next = updater(current);
			saveReviewComments(sessionId, next);
			return next;
		});
	};

	const toggleRead = () => {
		if (!activePath) return;
		const next = { ...readChecksums };
		if (isActiveRead) delete next[activePath];
		else next[activePath] = contentChecksum;
		setReadChecksums(next);
		saveReadChecksums(sessionId, next);
	};

	const sendBatch = async (subset: ReviewComment[]) => {
		if (subset.length === 0 || disconnected || sending || sendingRef.current) return;
		sendingRef.current = true;
		setSending(true);
		try {
			const sent = await onSendComments(formatReviewCommentsMessage(subset));
			if (
				sent === undefined ||
				sent.deliveryStatus === "failed" ||
				sent.deliveryStatus === "uncertain"
			) {
				if (sent === undefined) {
					toast.error(m.workspace_diff_comment_send_failed());
				}
				return;
			}
			const sentIds = new Set(subset.map((item) => item.id));
			updateComments((current) => current.filter((item) => !sentIds.has(item.id)));
			toast.success(m.workspace_diff_comment_sent());
		} catch (error) {
			toast.error(m.workspace_diff_comment_send_failed(), { description: errorMessage(error) });
		} finally {
			sendingRef.current = false;
			setSending(false);
		}
	};

	const handleApproveMergeClick = () => {
		if (!actionableProposal) return;
		const expectedDiffChecksum =
			fileQuery.data?.diffChecksum ?? status.data?.diffChecksum ?? actionableProposal.diffChecksum;
		const expectedSourceRevision =
			fileQuery.data?.sourceRevision ??
			status.data?.sourceRevision ??
			actionableProposal.sourceRevision;
		const targetBranch =
			fileQuery.data?.targetBranch !== undefined
				? fileQuery.data.targetBranch
				: status.data?.targetBranch;
		onApproveMerge({
			...(expectedDiffChecksum ? { expectedDiffChecksum } : {}),
			...(expectedSourceRevision ? { expectedSourceRevision } : {}),
			proposal: actionableProposal,
			...(targetBranch !== undefined ? { targetBranch } : {}),
		});
	};

	const showFileList = !compact || !activePath;
	const showDiffPane = !compact || activePath !== undefined;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<div className="flex min-h-0 flex-1">
				{showFileList ? (
					<WorkspaceChangesFileList
						files={files}
						activePath={activePath}
						compact={compact}
						wide={wide}
						isPending={status.isPending}
						isError={status.isError}
						errorMessage={status.error?.message}
						unavailable={status.data === null}
						commentCounts={commentCounts}
						readChecksums={readChecksums}
						activeChecksum={contentChecksum}
						onRetry={() => void status.refetch()}
						onSelectFile={(path) => onSelectFile(path)}
					/>
				) : null}

				{showDiffPane ? (
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						<div className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5">
							<div className="flex min-w-0 flex-1 items-center gap-2 max-md:basis-full">
								{compact ? (
									<IconButton
										size="sm"
										label={m.workspace_diff_files_back()}
										icon={<ArrowLeft aria-hidden="true" />}
										onClick={() => onSelectFile(undefined)}
									/>
								) : (
									<IconButton
										size="sm"
										label={m.workspace_diff_back()}
										icon={<ArrowLeft aria-hidden="true" />}
										onClick={onBack}
									/>
								)}
								{activePath ? (
									<>
										<span className="min-w-0 flex-1 truncate font-mono text-sm text-ink">
											{activePath}
										</span>
										{effectiveMode === "diff" && hasKnownHeaderStats ? (
											<span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
												<span className="text-success">+{headerAdditions}</span>
												<span className="text-destructive">−{headerDeletions}</span>
											</span>
										) : null}
									</>
								) : null}
							</div>
							{activePath ? (
								<div className="flex shrink-0 items-center gap-2 max-md:w-full max-md:justify-between">
									{!isUntracked ? (
										<SegmentedControl
											aria-label={m.workspace_review_tab_diff()}
											size="sm"
											value={mode}
											onValueChange={setMode}
											options={[
												{ value: "diff", label: m.workspace_review_tab_diff() },
												{ value: "code", label: m.workspace_review_tab_code() },
											]}
										/>
									) : null}
									{wide && effectiveMode === "diff" ? (
										<SegmentedControl
											aria-label={m.workspace_diff_unified()}
											size="sm"
											value={layout}
											onValueChange={setLayout}
											options={[
												{ value: "unified", label: m.workspace_diff_unified() },
												{ value: "split", label: m.workspace_diff_split() },
											]}
										/>
									) : null}
									<Button
										size="sm"
										variant={isActiveRead ? "accent" : "secondary"}
										leadingIcon={<Check aria-hidden="true" />}
										onClick={toggleRead}
									>
										{isActiveRead ? m.workspace_diff_marked_read() : m.workspace_diff_mark_read()}
									</Button>
								</div>
							) : null}
						</div>

						{!activePath ? (
							<div className="grid flex-1 place-items-center p-6">
								<EmptyState
									icon={<FileCode2 aria-hidden="true" />}
									title={m.workspace_diff_select_file()}
								/>
							</div>
						) : fileQuery.isPending ? (
							<div className="p-6">
								<Skeleton variant="rows" count={8} />
							</div>
						) : fileQuery.isError ? (
							<div className="grid flex-1 place-items-center p-6">
								<ErrorState
									variant="block"
									title={m.workspace_git_load_failed()}
									description={fileQuery.error.message}
									onRetry={() => void fileQuery.refetch()}
								/>
							</div>
						) : fileData?.truncated ? (
							<div className="border-b border-border bg-warning-soft px-4 py-1.5 text-xs text-ink">
								{m.workspace_git_truncated()}
							</div>
						) : null}

						{activePath && !fileQuery.isPending && !fileQuery.isError ? (
							effectiveMode === "code" && rawCode === null ? (
								<div className="grid flex-1 place-items-center p-6">
									<EmptyState title={m.workspace_git_code_unavailable()} />
								</div>
							) : effectiveMode === "code" && rawCode !== null && codeLines.length > 0 ? (
								<WorkspaceDiffViewer
									path={activePath}
									lines={codeLines}
									layout="unified"
									comments={comments}
									disabled={disconnected || sending}
									onAddComment={({ line, side, lineText, body }) =>
										updateComments((current) => [
											...current,
											{
												body,
												createdAt: new Date().toISOString(),
												id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
												line,
												lineText,
												path: activePath,
												side,
											},
										])
									}
									onAskComment={(comment) => void sendBatch([comment])}
									onDeleteComment={(id) =>
										updateComments((current) => current.filter((item) => item.id !== id))
									}
								/>
							) : diffBodyLines.length > 0 ? (
								<WorkspaceDiffViewer
									path={activePath}
									lines={diffBodyLines}
									layout={wide ? layout : "unified"}
									comments={comments}
									disabled={disconnected || sending}
									onAddComment={({ line, side, lineText, body }) =>
										updateComments((current) => [
											...current,
											{
												body,
												createdAt: new Date().toISOString(),
												id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
												line,
												lineText,
												path: activePath,
												side,
											},
										])
									}
									onAskComment={(comment) => void sendBatch([comment])}
									onDeleteComment={(id) =>
										updateComments((current) => current.filter((item) => item.id !== id))
									}
								/>
							) : (
								<div className="p-6">
									<CodeBlock code={rawCode ?? rawDiff} />
								</div>
							)
						) : null}
					</div>
				) : null}
			</div>

			<div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-t border-border bg-card px-4 py-2 max-md:flex-col max-md:items-stretch">
				<span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
					{comments.length > 0
						? m.workspace_diff_comments_count({ count: comments.length })
						: m.workspace_diff_comments_none()}
				</span>
				<div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
					{actionableProposal && isRunning ? (
						<span className="text-xs text-muted-foreground">
							{m.workspace_merge_disabled_running()}
						</span>
					) : null}
					<Button
						size="sm"
						variant="secondary"
						loading={sending}
						disabled={disconnected || sending || comments.length === 0}
						onClick={() => void sendBatch(comments)}
					>
						{m.workspace_diff_request_changes()}
					</Button>
					{actionableProposal ? (
						<Button
							size="sm"
							variant="primary"
							disabled={disconnected || isRunning}
							leadingIcon={<GitMerge aria-hidden="true" />}
							onClick={handleApproveMergeClick}
						>
							{m.workspace_proposals_approve_merge()}
						</Button>
					) : null}
				</div>
			</div>
		</div>
	);
}
