"use client";

import {
	Dialog as UiDialog,
	DialogBackdrop as UiDialogBackdrop,
	DialogClose as UiDialogClose,
	DialogContent as UiDialogContent,
	DialogDescription as UiDialogDescription,
	DialogTitle as UiDialogTitle,
	DialogTrigger as UiDialogTrigger,
} from "@ui-sdk/react/dialog";
import {
	Drawer as UiDrawer,
	DrawerBackdrop as UiDrawerBackdrop,
	DrawerClose as UiDrawerClose,
	DrawerContent as UiDrawerContent,
	DrawerDescription as UiDrawerDescription,
	DrawerHandle as UiDrawerHandle,
	DrawerTitle as UiDrawerTitle,
	DrawerTrigger as UiDrawerTrigger,
} from "@ui-sdk/react/drawer";
import { X } from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
	type ComponentProps,
	type ReactNode,
} from "react";
import { useCompactViewport } from "../lib/hooks/use-compact.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";

export const dialogMessages = {
	close: "Close",
	dragHandle: "Resize dialog",
};

export type DialogMessages = typeof dialogMessages;

interface DialogInternalContextValue {
	compact: boolean;
	setDismissible: (dismissible: boolean) => void;
}

const DialogInternalContext = createContext<DialogInternalContextValue | null>(null);

export interface DialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	dismissible?: boolean;
	children: ReactNode;
}

export function Dialog({ open, onOpenChange, dismissible: rootDismissible, children }: DialogProps) {
	const compact = useCompactViewport();
	const [contentDismissible, setContentDismissible] = useState(true);
	const effectiveDismissible = rootDismissible ?? contentDismissible;

	const setDismissible = useCallback((value: boolean) => {
		setContentDismissible(value);
	}, []);

	const ctx = useMemo(
		() => ({ compact, setDismissible }),
		[compact, setDismissible],
	);

	if (compact) {
		return (
			<DialogInternalContext.Provider value={ctx}>
				<UiDrawer
					open={open}
					onOpenChange={(next) => onOpenChange(next)}
					side="bottom"
					modal
					dismissible={effectiveDismissible}
				>
					{children}
				</UiDrawer>
			</DialogInternalContext.Provider>
		);
	}

	return (
		<DialogInternalContext.Provider value={ctx}>
			<UiDialog
				open={open}
				onOpenChange={(next) => onOpenChange(next)}
				dismissible={effectiveDismissible}
			>
				{children}
			</UiDialog>
		</DialogInternalContext.Provider>
	);
}

export function DialogTrigger(props: ComponentProps<typeof UiDialogTrigger>) {
	const ctx = useContext(DialogInternalContext);
	if (ctx?.compact) {
		return <UiDrawerTrigger {...(props as ComponentProps<typeof UiDrawerTrigger>)} />;
	}
	return <UiDialogTrigger {...props} />;
}

export function DialogClose(props: ComponentProps<typeof UiDialogClose>) {
	const ctx = useContext(DialogInternalContext);
	if (ctx?.compact) {
		return <UiDrawerClose {...(props as ComponentProps<typeof UiDrawerClose>)} />;
	}
	return <UiDialogClose {...props} />;
}

export interface DialogContentProps {
	title: ReactNode;
	description?: ReactNode;
	size?: "md" | "lg";
	footer?: ReactNode;
	dismissible?: boolean;
	labels?: Partial<DialogMessages>;
	className?: string;
	children: ReactNode;
}

const DIALOG_SIZE_CLASS: Record<"md" | "lg", string> = {
	md: "max-w-dialog",
	lg: "max-w-dialog-lg",
};

const FIELD_FOCUS_SELECTOR =
	"[data-slot=dialog-body] input:not([disabled]):not([type=hidden]), [data-slot=dialog-body] textarea:not([disabled]), [data-slot=dialog-body] select:not([disabled]), [data-slot=dialog-body] [role=combobox]:not([aria-disabled=true]), [data-slot=dialog-body] button:not([disabled])";

export function DialogContent({
	title,
	description,
	size = "md",
	footer,
	dismissible = true,
	labels,
	className,
	children,
}: DialogContentProps) {
	const ctx = useContext(DialogInternalContext);
	const t = useMessages("dialog", dialogMessages, labels);
	const setDismissible = ctx?.setDismissible;

	useEffect(() => {
		if (!setDismissible) return;
		setDismissible(dismissible);
		return () => setDismissible(true);
	}, [dismissible, setDismissible]);

	const compact = ctx?.compact ?? false;

	if (compact) {
		return (
			<>
				<UiDrawerBackdrop className="fixed inset-0 z-50 bg-scrim transition-opacity duration-220 ease-drawer data-starting-style:opacity-0 data-ending-style:opacity-0" />
				<UiDrawerContent
					initialFocus={FIELD_FOCUS_SELECTOR}
					className={cn(
						"flex max-h-[90dvh] w-full flex-col rounded-t-2xl border-t border-border bg-card pb-[max(20px,env(safe-area-inset-bottom))] text-ink shadow-overlay outline-none",
						className,
					)}
				>
					<div className="flex shrink-0 justify-center pt-2 pb-1">
						<UiDrawerHandle
							aria-label={t("dragHandle")}
							className="h-1 w-9 rounded-full bg-line2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</div>
					<header className="flex shrink-0 items-start gap-3 border-b border-border py-3 ps-5 pe-3">
						<div className="min-w-0 flex-1">
							<UiDrawerTitle className="wrap-anywhere text-lg font-semibold text-ink">{title}</UiDrawerTitle>
							{description !== undefined ? (
								<UiDrawerDescription className="mt-1 wrap-anywhere text-sm text-muted-foreground">
									{description}
								</UiDrawerDescription>
							) : null}
						</div>
						<UiDrawerClose
							render={
								<IconButton
									label={t("close")}
									disabled={!dismissible}
									size="md"
									icon={<X />}
								/>
							}
						/>
					</header>
					<div
						data-slot="dialog-body"
						className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5"
					>
						{children}
					</div>
					{footer !== undefined ? (
						<footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
							{footer}
						</footer>
					) : null}
				</UiDrawerContent>
			</>
		);
	}

	return (
		<>
			<UiDialogBackdrop className="fixed inset-0 z-50 bg-scrim transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0" />
			<UiDialogContent
				initialFocus={FIELD_FOCUS_SELECTOR}
				className={cn(
					"fixed inset-0 z-50 m-auto flex h-fit max-h-[calc(100dvh-3rem)] w-[calc(100%-3rem)] flex-col overflow-hidden rounded-2xl border border-border bg-card text-ink shadow-overlay outline-none",
					"transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
					DIALOG_SIZE_CLASS[size],
					className,
				)}
			>
				<header className="flex shrink-0 items-start gap-3 border-b border-border py-3 ps-5 pe-3">
					<div className="min-w-0 flex-1">
						<UiDialogTitle className="wrap-anywhere text-lg font-semibold text-ink">{title}</UiDialogTitle>
						{description !== undefined ? (
							<UiDialogDescription className="mt-1 wrap-anywhere text-sm text-muted-foreground">
								{description}
							</UiDialogDescription>
						) : null}
					</div>
					<UiDialogClose
						render={
							<IconButton
								label={t("close")}
								disabled={!dismissible}
								size="md"
								icon={<X />}
							/>
						}
					/>
				</header>
				<div
					data-slot="dialog-body"
					className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5"
				>
					{children}
				</div>
				{footer !== undefined ? (
					<footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
						{footer}
					</footer>
				) : null}
			</UiDialogContent>
		</>
	);
}
