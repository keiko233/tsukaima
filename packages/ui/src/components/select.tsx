"use client";

import {
	Select as UiSelect,
	SelectContent as UiSelectContent,
	SelectEmpty as UiSelectEmpty,
	SelectGroup as UiSelectGroup,
	SelectGroupLabel as UiSelectGroupLabel,
	SelectInput as UiSelectInput,
	SelectItem as UiSelectItem,
	SelectItemIndicator as UiSelectItemIndicator,
	SelectList as UiSelectList,
	SelectSeparator as UiSelectSeparator,
	SelectTrigger as UiSelectTrigger,
	SelectValue as UiSelectValue,
	type SelectProps as UiSelectProps,
} from "@ui-sdk/react/select";
import { Check, ChevronDown, Search } from "lucide-react";
import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { TOUCH_HIT_BORDERED_CLASS, TOUCH_HIT_FIELD_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";
import type { ControlSize } from "./button.tsx";

export const selectMessages = {
	searchPlaceholder: "Search…",
	searchLabel: "Search options",
	empty: "No matches",
};

export type SelectMessages = typeof selectMessages;

export interface SelectProps<V extends string = string> extends Omit<
	UiSelectProps<V>,
	"multiple" | "value" | "defaultValue" | "onValueChange"
> {
	value?: V | null;
	defaultValue?: V | null;
	onValueChange?: (value: V) => void;
	className?: string;
	children: ReactNode;
}

function collectLabels(children: ReactNode, labels: Map<string, string>) {
	Children.forEach(children, (child) => {
		if (!isValidElement<{ children?: ReactNode; value?: string; label?: string }>(child)) return;
		if (child.type === SelectItem && child.props.value !== undefined) {
			const { value, label, children: content } = child.props;
			labels.set(value, label ?? (typeof content === "string" ? content : value));
		} else {
			collectLabels(child.props.children, labels);
		}
	});
}

export function Select<V extends string = string>({
	value,
	defaultValue,
	onValueChange,
	disabled,
	items,
	itemToLabel,
	className,
	children,
	...props
}: SelectProps<V>) {
	const labels = new Map<string, string>();
	if (items === undefined && itemToLabel === undefined) collectLabels(children, labels);

	const select = (
		<UiSelect<V>
			{...props}
			{...(value === undefined ? {} : { value })}
			{...(defaultValue === undefined ? {} : { defaultValue })}
			{...(disabled === undefined ? {} : { disabled })}
			{...(items === undefined ? {} : { items })}
			{...(labels.size === 0 && itemToLabel === undefined
				? {}
				: { itemToLabel: itemToLabel ?? ((v: V) => labels.get(v) ?? v) })}
			onValueChange={(next) => {
				if (next !== null) onValueChange?.(next);
			}}
		>
			{children}
		</UiSelect>
	);

	return className ? <div className={cn("min-w-0", className)}>{select}</div> : select;
}

export interface SelectTriggerProps extends Omit<
	ComponentProps<typeof UiSelectTrigger>,
	"children" | "className"
> {
	size?: ControlSize;
	invalid?: boolean;
	placeholder?: string;
	variant?: "field" | "chip";
	"aria-label"?: string;
	className?: string;
	children?: ReactNode;
}

const FIELD_SIZE_CLASS: Record<ControlSize, string> = {
	sm: "h-7",
	md: "h-8",
	lg: "h-10",
};

export function SelectTrigger({
	size = "md",
	invalid = false,
	placeholder,
	variant = "field",
	className,
	children,
	...props
}: SelectTriggerProps) {
	return (
		<UiSelectTrigger
			{...props}
			aria-invalid={invalid || props["aria-invalid"] || undefined}
			className={cn(
				"inline-flex max-w-full min-w-0 items-center justify-between transition-colors duration-120",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				"data-disabled:pointer-events-none data-disabled:opacity-45",
				"[&>[data-slot=select-value]]:min-w-0 [&>[data-slot=select-value]]:truncate",
				"[&>[data-slot=select-value][data-placeholder]]:text-muted-foreground",
				variant === "chip"
					? cn(
							"relative h-7 gap-1.5 rounded-full border border-line2 bg-card px-2.5 text-sm text-ink-soft hover:bg-hover touch:h-9 touch:px-3",
							TOUCH_HIT_BORDERED_CLASS,
						)
					: cn(
							TOUCH_HIT_FIELD_CLASS,
							"relative w-full gap-2 rounded-md border bg-card px-2.5 text-start text-sm text-ink touch:h-10",
							invalid ? "border-destructive" : "border-input",
							FIELD_SIZE_CLASS[size],
						),
				className,
			)}
		>
			{children ?? <SelectValue {...(placeholder === undefined ? {} : { placeholder })} />}
			<ChevronDown
				aria-hidden="true"
				className={cn(
					"shrink-0 text-muted-foreground",
					variant === "chip" ? "size-3" : "size-3.5",
				)}
			/>
		</UiSelectTrigger>
	);
}

export const SelectValue = UiSelectValue;
export const SelectGroup = UiSelectGroup;
export const SelectList = UiSelectList;
export const SelectSeparator = ({
	className,
	...props
}: ComponentProps<typeof UiSelectSeparator> & { className?: string }) => (
	<UiSelectSeparator {...props} className={cn("my-1 h-px bg-border", className)} />
);

export function SelectGroupLabel({
	className,
	...props
}: ComponentProps<typeof UiSelectGroupLabel> & { className?: string }) {
	return (
		<UiSelectGroupLabel
			{...props}
			className={cn("px-2 py-1 text-xs font-medium text-muted-foreground", className)}
		/>
	);
}

export function SelectContent({
	className,
	...props
}: ComponentProps<typeof UiSelectContent> & { className?: string }) {
	return (
		<UiSelectContent
			sideOffset={6}
			{...props}
			className={cn(
				"z-60 max-h-(--available-height) max-w-(--available-width) min-w-(--anchor-width) overflow-auto rounded-xl border border-border bg-card p-1 text-ink shadow-floating",
				className,
			)}
		/>
	);
}

export interface SelectSearchProps extends Omit<
	ComponentProps<typeof UiSelectInput>,
	"className"
> {
	className?: string;
	labels?: Partial<SelectMessages>;
}

export function SelectSearch({ placeholder, labels, className, ...props }: SelectSearchProps) {
	const t = useMessages("select", selectMessages, labels);
	return (
		<div
			className={cn(
				"mb-1 flex h-8 items-center gap-2 border-b border-border px-2 touch:h-11",
				className,
			)}
		>
			<Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
			<UiSelectInput
				{...props}
				aria-label={props["aria-label"] ?? t("searchLabel")}
				placeholder={placeholder ?? t("searchPlaceholder")}
				className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-muted-foreground focus-visible:outline-none touch:text-lg"
			/>
		</div>
	);
}

export function SelectEmpty({
	children,
	labels,
	className,
	...props
}: Omit<ComponentProps<typeof UiSelectEmpty>, "className"> & {
	className?: string;
	labels?: Partial<SelectMessages>;
}) {
	const t = useMessages("select", selectMessages, labels);
	return (
		<UiSelectEmpty
			{...props}
			className={cn(
				"px-2 py-3 text-center text-sm text-muted-foreground empty:hidden empty:p-0",
				className,
			)}
		>
			{children ?? t("empty")}
		</UiSelectEmpty>
	);
}

export interface SelectItemProps extends Omit<
	ComponentProps<typeof UiSelectItem<string>>,
	"children" | "className"
> {
	value: string;
	label?: string;
	description?: ReactNode;
	disabled?: boolean;
	className?: string;
	children?: ReactNode;
}

export function SelectItem({
	value,
	label,
	description,
	disabled,
	className,
	children,
	...props
}: SelectItemProps) {
	const itemLabel = label ?? (typeof children === "string" ? children : value);
	return (
		<UiSelectItem
			{...props}
			value={value}
			label={itemLabel}
			{...(disabled === undefined ? {} : { disabled })}
			className={cn(
				"flex min-h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-sm text-ink outline-none transition-colors duration-120 touch:min-h-11",
				"data-highlighted:bg-hover data-disabled:pointer-events-none data-disabled:opacity-45",
				className,
			)}
		>
			<div className="min-w-0 flex-1 text-start wrap-anywhere">
				<div>{children ?? itemLabel}</div>
				{description !== undefined && description !== null ? (
					<div className="text-xs text-muted-foreground">{description}</div>
				) : null}
			</div>
			<UiSelectItemIndicator className="shrink-0 text-accent-ink">
				<Check aria-hidden="true" className="size-3.5" />
			</UiSelectItemIndicator>
		</UiSelectItem>
	);
}
