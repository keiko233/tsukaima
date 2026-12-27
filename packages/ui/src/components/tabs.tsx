"use client";

import {
	Tabs as UiTabs,
	TabsList as UiTabsList,
	TabsPanel as UiTabsPanel,
	TabsTab as UiTabsTab,
} from "@ui-sdk/react/tabs";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface TabsProps<V extends string = string> extends Omit<
	ComponentProps<typeof UiTabs<V>>,
	"onValueChange"
> {
	value?: V;
	defaultValue?: V;
	onValueChange?: (value: V) => void;
	children: ReactNode;
}

export function Tabs<V extends string = string>({
	value,
	defaultValue,
	onValueChange,
	...props
}: TabsProps<V>) {
	return (
		<UiTabs<V>
			{...props}
			{...(value === undefined ? {} : { value })}
			{...(defaultValue === undefined ? {} : { defaultValue })}
			onValueChange={(next) => {
				if (next !== null) onValueChange?.(next);
			}}
		/>
	);
}

export function TabsList({
	className,
	...props
}: ComponentProps<typeof UiTabsList> & { className?: string }) {
	return (
		<UiTabsList
			{...props}
			className={cn(
				"flex flex-nowrap gap-5 overflow-x-auto border-b border-border scrollbar-hide",
				className,
			)}
		/>
	);
}

export interface TabsTriggerProps extends Omit<
	ComponentProps<typeof UiTabsTab>,
	"children" | "className" | "value"
> {
	value: string;
	count?: number;
	disabled?: boolean;
	className?: string;
	children: ReactNode;
}

export function TabsTrigger({
	value,
	count,
	disabled,
	className,
	children,
	...props
}: TabsTriggerProps) {
	return (
		<UiTabsTab
			{...props}
			value={value}
			{...(disabled === undefined ? {} : { disabled })}
			className={cn(
				"relative inline-flex h-10 shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors duration-120 hover:text-ink touch:h-11 touch:min-w-11 touch:justify-center",
				"data-selected:text-ink data-selected:after:absolute data-selected:after:inset-x-0 data-selected:after:bottom-0 data-selected:after:h-0.5 data-selected:after:bg-accent-ink data-selected:after:content-['']",
				"data-disabled:pointer-events-none data-disabled:opacity-45",
				"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
				className,
			)}
		>
			<span>{children}</span>
			{count !== undefined ? (
				<span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
			) : null}
		</UiTabsTab>
	);
}

export function TabsContent({
	className,
	keepMounted = true,
	...props
}: ComponentProps<typeof UiTabsPanel> & { className?: string }) {
	return <UiTabsPanel keepMounted={keepMounted} {...props} className={cn("mt-4", className)} />;
}
