"use client";

import { Banner } from "@tsukaima/ui/components/banner";
import { CodeBlock as UiCodeBlock } from "@tsukaima/ui/components/code-block";
import { EmptyState as UiEmptyState } from "@tsukaima/ui/components/empty-state";
import { KeyValue } from "@tsukaima/ui/components/key-value";
import { Meter } from "@tsukaima/ui/components/meter";
import { PageHeader } from "@tsukaima/ui/components/page-header";
import { SettingsGroup } from "@tsukaima/ui/components/settings-group";
import { Skeleton as UiSkeleton } from "@tsukaima/ui/components/skeleton";
import { Toolbar } from "@tsukaima/ui/components/toolbar";
import { cn } from "@tsukaima/ui/lib/utils";
import { Children, isValidElement, type ComponentPropsWithRef, type ReactNode } from "react";

export function PluginPage({
	title,
	description,
	actions,
	children,
	embedded = true,
}: {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
	embedded?: boolean;
}) {
	return (
		<section className="flex flex-col gap-5">
			{embedded ? (
				<>
					<h2 className="sr-only">{title}</h2>
					{(description != null || actions != null) && (
						<div className="flex flex-wrap items-center justify-between gap-3">
							{description != null && <p className="min-w-0 wrap-anywhere text-base text-muted-foreground">{description}</p>}
							{actions != null && <div className="ms-auto flex items-center gap-2">{actions}</div>}
						</div>
					)}
				</>
			) : (
				<PageHeader
					headingLevel={2}
					title={title}
					{...(description == null ? {} : { meta: [description] })}
					{...(actions == null ? {} : { extra: actions })}
				/>
			)}
			{children}
		</section>
	);
}

export function PluginSection({
	title,
	description,
	actions,
	children,
	className,
}: {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<SettingsGroup
			title={title}
			description={description}
			actions={actions}
			className={className}
		>
			{children}
		</SettingsGroup>
	);
}

export function PluginToolbar({
	label = "Toolbar",
	trailing,
	children,
}: {
	label?: string;
	trailing?: ReactNode;
	children: ReactNode;
}) {
	return <Toolbar label={label} leading={children} trailing={trailing} />;
}

export function ProgressBar({
	current,
	total,
	label,
}: {
	current: number;
	total?: number;
	label?: string;
}) {
	const valueText = total === undefined ? String(current) : `${current} / ${total}`;
	return (
		<Meter
			label={label ?? ""}
			kind="progress"
			value={total === undefined ? undefined : current}
			max={total ?? 100}
			size={4}
			valueText={valueText}
		/>
	);
}

function toKeyValueItems(
	items: readonly { readonly id?: string; readonly label: ReactNode; readonly value: ReactNode }[],
) {
	return Children.toArray(
		items.map((item) => item.label),
	).map((_, index) => {
		const item = items[index]!;
		const id =
			item.id ?? (isValidElement(item.label) ? String(item.label.key ?? index) : `${index}-${String(item.label)}`);
		return { id, label: item.label, value: item.value };
	});
}

export function Stat({ label, value }: { label: ReactNode; value: ReactNode }) {
	return <KeyValue items={[{ id: "stat", label, value, mono: true }]} />;
}

export function StatGrid({
	items,
	className,
}: {
	items: readonly { readonly id?: string; readonly label: ReactNode; readonly value: ReactNode }[];
	className?: string;
}) {
	return (
		<KeyValue
			items={toKeyValueItems(items).map((item) => ({ ...item, mono: true }))}
			className={className}
		/>
	);
}

export function KeyValueList({
	items,
	className,
}: {
	items: readonly { readonly id?: string; readonly label: ReactNode; readonly value: ReactNode }[];
	className?: string;
}) {
	return <KeyValue items={toKeyValueItems(items)} className={className} />;
}

export function EmptyState({
	icon,
	title,
	description,
	action,
}: {
	icon?: ReactNode;
	title: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
}) {
	return (
		<UiEmptyState
			{...(icon === undefined ? {} : { icon })}
			title={title}
			{...(description === undefined ? {} : { description })}
			{...(action === undefined ? {} : { action })}
		/>
	);
}

export function Alert({
	tone = "info",
	title,
	children,
}: {
	tone?: "danger" | "info" | "success" | "warning";
	title?: ReactNode;
	children?: ReactNode;
}) {
	const bannerTone = tone === "success" ? "info" : tone;
	return (
		<Banner tone={bannerTone} title={title}>
			{children}
		</Banner>
	);
}

export function Skeleton({ className }: { className?: string }) {
	return <UiSkeleton variant="rows" count={3} delayMs={0} className={className} />;
}

export function RelativeTime({ value }: { value: number | string | null | undefined }) {
	if (value === null || value === undefined || value === "") return <span>—</span>;
	const date = typeof value === "number" ? new Date(value) : new Date(value);
	if (Number.isNaN(date.getTime())) return <span>{String(value)}</span>;
	const label = date.toLocaleString();
	return (
		<time dateTime={date.toISOString()} title={label} className="tabular-nums">
			{label}
		</time>
	);
}

export function CodeBlock({ children, className }: { children: ReactNode; className?: string }) {
	if (typeof children === "string") {
		return <UiCodeBlock code={children} className={className} />;
	}
	return (
		<pre
			className={cn(
				"max-h-72 overflow-auto rounded-md bg-sunk p-3 font-mono text-xs text-ink-soft tabular-nums",
				className,
			)}
		>
			<code>{children}</code>
		</pre>
	);
}

export interface FieldProps extends ComponentPropsWithRef<"div"> {
	label?: ReactNode;
	hint?: ReactNode;
	error?: ReactNode;
	required?: boolean;
}

export function Field({ label, hint, error, required, className, children, ...rest }: FieldProps) {
	return (
		<div className={cn("flex flex-col gap-1.5", className)} {...rest}>
			{label ? (
				<div className="text-xs font-medium text-ink">
					{label}
					{required ? <span className="ml-0.5 text-destructive">*</span> : null}
				</div>
			) : null}
			{children}
			{error ? (
				<p className="wrap-anywhere text-xs text-destructive">{error}</p>
			) : hint ? (
				<p className="wrap-anywhere text-xs text-muted-foreground">{hint}</p>
			) : null}
		</div>
	);
}
