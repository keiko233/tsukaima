"use client";

import {
	AlertDialog,
	AlertDialogBackdrop,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { CircleAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";

export const confirmDialogMessages = {
	cancel: "Cancel",
};

export type ConfirmDialogMessages = typeof confirmDialogMessages;

export interface ConfirmDialogAlternative {
	label: string;
	icon?: ReactNode;
	onSelect: () => Promise<void> | void;
}

export interface ConfirmDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description: ReactNode;
	confirmLabel: string;
	confirmIcon?: ReactNode;
	confirmDisabled?: boolean;
	tone?: "danger" | "primary";
	alternative?: ConfirmDialogAlternative;
	onConfirm: () => Promise<void> | void;
	loading?: boolean;
	labels?: Partial<ConfirmDialogMessages>;
	className?: string;
}

function toErrorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	confirmIcon,
	confirmDisabled = false,
	tone = "danger",
	alternative,
	onConfirm,
	loading = false,
	labels,
	className,
}: ConfirmDialogProps) {
	const t = useMessages("confirmDialog", confirmDialogMessages, labels);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const [pendingAction, setPendingAction] = useState<"confirm" | "alternative" | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			setError(null);
			setPendingAction(null);
		}
	}, [open]);

	const busy = loading || pendingAction !== null;

	const runAction = async (
		kind: "confirm" | "alternative",
		action: () => Promise<void> | void,
	) => {
		setError(null);
		setPendingAction(kind);
		try {
			await action();
			onOpenChange(false);
		} catch (err) {
			setError(toErrorText(err));
		} finally {
			setPendingAction(null);
		}
	};

	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				if (!next && busy) return;
				onOpenChange(next);
			}}
			dismissible={!busy}
		>
			<AlertDialogBackdrop className="fixed inset-0 z-50 bg-scrim transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0" />
			<AlertDialogContent
				initialFocus={() => cancelRef.current}
				className={cn(
					"fixed inset-0 z-50 m-auto flex h-fit max-h-[calc(100dvh-3rem)] w-[calc(100%-3rem)] max-w-confirm flex-col gap-4 overflow-auto rounded-2xl border border-border bg-card p-5 text-ink shadow-overlay outline-none",
					"transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
					className,
				)}
			>
				<div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
					<AlertDialogTitle className="text-lg font-semibold text-ink">{title}</AlertDialogTitle>
					<AlertDialogDescription className="text-base text-muted-foreground">
						{description}
					</AlertDialogDescription>
					{error !== null ? (
						<p
							role="alert"
							className="mt-2 inline-flex min-w-0 items-start gap-1.5 text-sm text-destructive"
						>
							<CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
							<span className="min-w-0 wrap-anywhere">{error}</span>
						</p>
					) : null}
				</div>
				<div className="flex flex-wrap items-center justify-start gap-2">
					<Button
						variant={tone === "danger" ? "danger" : "primary"}
						filled={tone === "danger"}
						loading={loading || pendingAction === "confirm"}
						disabled={confirmDisabled || pendingAction === "alternative"}
						leadingIcon={confirmIcon}
						onClick={() => void runAction("confirm", onConfirm)}
					>
						{confirmLabel}
					</Button>
					{alternative !== undefined ? (
						<Button
							variant="secondary"
							loading={pendingAction === "alternative"}
							disabled={loading || pendingAction === "confirm"}
							leadingIcon={alternative.icon}
							onClick={() => void runAction("alternative", alternative.onSelect)}
						>
							{alternative.label}
						</Button>
					) : null}
					<AlertDialogClose
						render={
							<Button ref={cancelRef} variant="ghost" disabled={busy}>
								{t("cancel")}
							</Button>
						}
					/>
				</div>
			</AlertDialogContent>
		</AlertDialog>
	);
}
