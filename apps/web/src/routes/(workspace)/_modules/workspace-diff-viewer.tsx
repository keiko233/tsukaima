"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import { CornerDownRight, MessageSquarePlus, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Avatar, Button, IconButton, Textarea } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { buildSplitDiffRows, type ParsedDiffLine } from "@/lib/workspace-diff";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import type { ReviewComment } from "./workspace-review-store";

const ROW_ESTIMATE_PX = 24;

function CommentCard({
	comment,
	disabled,
	onAsk,
	onDelete,
}: {
	readonly comment: ReviewComment;
	readonly disabled: boolean;
	readonly onAsk: (comment: ReviewComment) => void;
	readonly onDelete: (id: string) => void;
}) {
	return (
		<div className="my-2 ml-12 mr-4 max-w-2xl rounded-xl border border-border bg-card p-3 font-sans">
			<div className="flex items-center gap-2 text-xs text-muted-foreground">
				<Avatar name={m.message_sender_webui()} size={24} decorative />
				<span className="font-medium text-ink">{m.message_sender_webui()}</span>
				<span className="tabular-nums">{formatTimestamp(comment.createdAt)}</span>
			</div>
			<p className="mt-2 whitespace-pre-wrap text-sm text-ink">{comment.body}</p>
			<div className="mt-2.5 flex items-center gap-2">
				<Button
					size="sm"
					variant="accent"
					disabled={disabled}
					leadingIcon={<CornerDownRight aria-hidden="true" />}
					onClick={() => onAsk(comment)}
				>
					{m.workspace_diff_comment_ask()}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					leadingIcon={<Trash2 aria-hidden="true" />}
					onClick={() => onDelete(comment.id)}
				>
					{m.workspace_diff_comment_delete()}
				</Button>
			</div>
		</div>
	);
}

function CommentComposer({
	line,
	onSave,
	onCancel,
}: {
	readonly line: number;
	readonly onSave: (body: string) => void;
	readonly onCancel: () => void;
}) {
	const [body, setBody] = useState("");
	return (
		<div className="my-2 ml-12 mr-4 max-w-2xl space-y-2 rounded-xl border border-line2 bg-card p-3 font-sans">
			<Textarea
				autoFocus
				rows={2}
				value={body}
				onValueChange={setBody}
				aria-label={m.workspace_diff_add_comment({ line })}
				placeholder={m.workspace_diff_comment_placeholder()}
			/>
			<div className="flex items-center gap-2">
				<Button
					size="sm"
					variant="primary"
					disabled={body.trim().length === 0}
					onClick={() => onSave(body.trim())}
				>
					{m.workspace_diff_comment_save()}
				</Button>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					{m.cancel()}
				</Button>
			</div>
		</div>
	);
}

function diffCellClass(kind: ParsedDiffLine["kind"] | undefined): string {
	if (kind === "add") return "bg-success-soft text-ink";
	if (kind === "del") return "bg-destructive-soft text-ink";
	return "text-ink-soft";
}

export function WorkspaceDiffViewer({
	path,
	lines,
	layout,
	comments,
	disabled,
	onAddComment,
	onAskComment,
	onDeleteComment,
}: {
	readonly path: string;
	readonly lines: readonly ParsedDiffLine[];
	readonly layout: "unified" | "split";
	readonly comments: readonly ReviewComment[];
	readonly disabled: boolean;
	readonly onAddComment: (input: { line: number; side: "old" | "new"; lineText: string; body: string }) => void;
	readonly onAskComment: (comment: ReviewComment) => void;
	readonly onDeleteComment: (id: string) => void;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const [draftTarget, setDraftTarget] = useState<{
		readonly line: number;
		readonly side: "old" | "new";
		readonly lineText: string;
	} | null>(null);

	const splitRows = useMemo(
		() => (layout === "split" ? buildSplitDiffRows(lines) : []),
		[layout, lines],
	);

	const commentsByLine = useMemo(() => {
		const map = new Map<string, ReviewComment[]>();
		for (const comment of comments) {
			if (comment.path !== path) continue;
			const key = `${comment.side}:${comment.line}`;
			const existing = map.get(key) ?? [];
			existing.push(comment);
			map.set(key, existing);
		}
		return map;
	}, [comments, path]);

	const rowCount = layout === "split" ? splitRows.length : lines.length;
	const virtualizer = useVirtualizer({
		count: rowCount,
		estimateSize: (index) => {
			if (layout === "unified") {
				const item = lines[index];
				if (item) {
					const lineNum = item.newLine ?? item.oldLine;
					const side: "old" | "new" = item.newLine !== null ? "new" : "old";
					const hasComments =
						lineNum !== null && (commentsByLine.get(`${side}:${lineNum}`)?.length ?? 0) > 0;
					const hasDraft =
						lineNum !== null && draftTarget?.line === lineNum && draftTarget.side === side;
					if (hasComments || hasDraft) return 150;
				}
			}
			return ROW_ESTIMATE_PX;
		},
		getItemKey: (index) =>
			layout === "split" ? (splitRows[index]?.id ?? index) : (lines[index]?.id ?? index),
		getScrollElement: () => scrollRef.current,
		overscan: 20,
	});

	return (
		<div
			ref={scrollRef}
			data-testid="workspace-diff-scroller"
			className="min-h-0 flex-1 overflow-auto bg-background font-mono text-xs leading-6"
		>
			<div
				className="relative min-w-full"
				style={{ height: `${virtualizer.getTotalSize()}px` }}
			>
				{virtualizer.getVirtualItems().map((virtualRow) => {
					if (layout === "split") {
						const row = splitRows[virtualRow.index];
						if (!row) return null;
						return (
							<div
								key={virtualRow.key}
								data-index={virtualRow.index}
								ref={virtualizer.measureElement}
								className="absolute top-0 left-0 w-full min-w-max"
								style={{ transform: `translateY(${virtualRow.start}px)` }}
							>
								{row.kind === "meta" || row.kind === "hunk" ? (
									<div className="bg-sunk px-4 py-0.5 text-muted-foreground">
										{row.headerText}
									</div>
								) : (
									<div className="grid grid-cols-2 divide-x divide-border">
										<div className={cn("flex min-w-0", diffCellClass(row.left?.kind))}>
											<span className="w-11 shrink-0 select-none pe-2 text-end text-muted-foreground tabular-nums">
												{row.left?.oldLine ?? ""}
											</span>
											<span className="w-4 shrink-0 select-none text-center text-destructive">
												{row.left?.kind === "del" ? "−" : ""}
											</span>
											<span className="whitespace-pre pr-4">{row.left?.text ?? ""}</span>
										</div>
										<div className={cn("flex min-w-0", diffCellClass(row.right?.kind))}>
											<span className="w-11 shrink-0 select-none pe-2 text-end text-muted-foreground tabular-nums">
												{row.right?.newLine ?? ""}
											</span>
											<span className="w-4 shrink-0 select-none text-center text-success">
												{row.right?.kind === "add" ? "+" : ""}
											</span>
											<span className="whitespace-pre pr-4">{row.right?.text ?? ""}</span>
										</div>
									</div>
								)}
							</div>
						);
					}

					const line = lines[virtualRow.index];
					if (!line) return null;
					const lineNum = line.newLine ?? line.oldLine;
					const side: "old" | "new" = line.newLine !== null ? "new" : "old";
					const canComment = line.kind !== "meta" && line.kind !== "hunk" && lineNum !== null;
					const attachedComments =
						lineNum !== null ? (commentsByLine.get(`${side}:${lineNum}`) ?? []) : [];
					const isDrafting =
						lineNum !== null && draftTarget?.line === lineNum && draftTarget.side === side;

					return (
						<div
							key={virtualRow.key}
							data-index={virtualRow.index}
							ref={virtualizer.measureElement}
							className="absolute top-0 left-0 w-full"
							style={{ transform: `translateY(${virtualRow.start}px)` }}
						>
							{line.kind === "meta" || line.kind === "hunk" ? (
								<div className="bg-sunk px-4 py-0.5 whitespace-pre text-muted-foreground">
									{line.text}
								</div>
							) : (
								<div
									className={cn(
										"group flex min-w-max items-start hover:brightness-97",
										diffCellClass(line.kind),
									)}
								>
									<span className="w-11 shrink-0 select-none pe-2 text-end text-muted-foreground tabular-nums">
										{line.oldLine ?? ""}
									</span>
									<span className="w-11 shrink-0 select-none pe-2 text-end text-muted-foreground tabular-nums">
										{line.newLine ?? ""}
									</span>
									<span className="flex w-7 shrink-0 items-center justify-center">
										{canComment ? (
											<IconButton
												size="sm"
												label={m.workspace_diff_add_comment({ line: lineNum })}
												icon={<MessageSquarePlus aria-hidden="true" />}
												className="size-6 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
												onClick={() =>
													setDraftTarget({
														line: lineNum,
														lineText: line.text,
														side,
													})
												}
											/>
										) : null}
									</span>
									<span
										aria-hidden="true"
										className={cn(
											"w-4 shrink-0 select-none text-center",
											line.kind === "add" && "text-success",
											line.kind === "del" && "text-destructive",
										)}
									>
										{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
									</span>
									<span className="whitespace-pre pr-6">{line.text}</span>
								</div>
							)}
							{attachedComments.map((comment) => (
								<CommentCard
									key={comment.id}
									comment={comment}
									disabled={disabled}
									onAsk={onAskComment}
									onDelete={onDeleteComment}
								/>
							))}
							{isDrafting ? (
								<CommentComposer
									line={lineNum}
									onCancel={() => setDraftTarget(null)}
									onSave={(body) => {
										onAddComment({
											body,
											line: lineNum,
											lineText: line.text,
											side,
										});
										setDraftTarget(null);
									}}
								/>
							) : null}
						</div>
					);
				})}
			</div>
		</div>
	);
}
