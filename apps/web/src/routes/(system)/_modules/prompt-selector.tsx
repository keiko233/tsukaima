"use client";

import { Button, cn } from "@tsukaima/ui";
import { useId, type ReactNode } from "react";
import { m } from "@/paraglide/messages";
import { Modal, ModalActions } from "../../_modules/ui/modal";

export function SelectorGroup({ children, title }: { children: ReactNode; title: string }) {
	return (
		<div>
			<h3 className="px-3 pb-1 text-[13px] font-medium text-muted-foreground">{title}</h3>
			<ul>{children}</ul>
		</div>
	);
}

export function SelectorItem({
	children,
	onClick,
	selected,
}: {
	children: ReactNode;
	onClick: () => void;
	selected: boolean;
}) {
	return (
		<li>
			<button
				type="button"
				aria-current={selected ? "true" : undefined}
				onClick={onClick}
				className={cn(
					"flex w-full items-center rounded-md px-3 py-1.5 text-start text-[13px] text-muted-foreground transition-colors",
					"hover:bg-line2 hover:text-ink focus-visible:bg-line2 focus-visible:text-ink focus-visible:outline-none",
					selected && "bg-line2 font-medium text-ink",
				)}
			>
				<span className="min-w-0 truncate">{children}</span>
			</button>
		</li>
	);
}

export function PromptText({
	label,
	value,
	onChange,
}: {
	label: string;
	value: string;
	onChange: (text: string) => void;
}) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className="block text-xs font-medium text-muted-foreground">
				{label}
			</label>
			<textarea
				id={id}
				className="block min-h-72 w-full resize-y rounded-md border border-border bg-card p-3 font-mono text-xs leading-5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring"
				maxLength={20_000}
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</div>
	);
}

export function ErrorText({ error }: { error: Error | null }) {
	return error ? (
		<p role="alert" className="text-xs text-destructive">
			{error.message}
		</p>
	) : null;
}

export function ConfirmDialog({
	actionLabel,
	description,
	loading = false,
	onConfirm,
	onOpenChange,
	open,
	title,
}: {
	actionLabel: string;
	description: string;
	loading?: boolean;
	onConfirm: () => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	title: string;
}) {
	return (
		<Modal open={open} onOpenChange={onOpenChange} title={title} description={description}>
			<ModalActions>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={loading}
					onClick={() => onOpenChange(false)}
				>
					{m.cancel()}
				</Button>
				<Button type="button" size="sm" variant="danger" loading={loading} onClick={onConfirm}>
					{actionLabel}
				</Button>
			</ModalActions>
		</Modal>
	);
}

export function EditorHeading({ children, meta }: { children: ReactNode; meta?: ReactNode }) {
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-2">
			<h2 className="text-sm font-semibold text-ink">{children}</h2>
			{meta == null ? null : <span className="text-xs text-muted-foreground">{meta}</span>}
		</div>
	);
}

export function ActionBar({ children, dirty }: { children: ReactNode; dirty: boolean }) {
	return (
		<div
			className={`flex flex-wrap items-center justify-between gap-2 border-t border-border py-3 ${
				dirty ? "sticky bottom-0 z-10 bg-background" : ""
			}`}
		>
			<span aria-live="polite" className="text-xs text-amber">
				{dirty ? m.settings_unsaved_changes() : null}
			</span>
			<div className="flex flex-wrap items-center gap-2">{children}</div>
		</div>
	);
}
