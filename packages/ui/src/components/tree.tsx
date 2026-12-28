"use client";

import {
	Tree as UiTree,
	TreeGroup as UiTreeGroup,
	TreeItem as UiTreeItem,
	TreeItemIndicator as UiTreeItemIndicator,
	TreeItemLabel as UiTreeItemLabel,
	type TreeItemData,
} from "@ui-sdk/react/tree";
import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export type { TreeItemData };

export function Tree({
	className,
	...props
}: ComponentProps<typeof UiTree> & { className?: string }) {
	return <UiTree {...props} className={cn("flex min-h-0 flex-col gap-0.5", className)} />;
}

export function TreeItem({
	className,
	...props
}: ComponentProps<typeof UiTreeItem> & { className?: string }) {
	return <UiTreeItem {...props} className={cn("flex flex-col outline-none", className)} />;
}

export function TreeItemLabel({
	className,
	...props
}: ComponentProps<typeof UiTreeItemLabel> & { className?: string }) {
	return (
		<UiTreeItemLabel
			{...props}
			className={cn(
				"flex min-w-0 cursor-pointer items-center gap-2 rounded-lg outline-none transition-colors duration-120",
				"focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
				className,
			)}
		/>
	);
}

export function TreeItemIndicator({
	className,
	children,
	...props
}: ComponentProps<typeof UiTreeItemIndicator> & { className?: string; children?: ReactNode }) {
	return (
		<UiTreeItemIndicator
			{...props}
			className={cn(
				"inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground transition-transform duration-120 data-expanded:rotate-90",
				className,
			)}
		>
			{children ?? <ChevronRight aria-hidden="true" className="size-3.5" />}
		</UiTreeItemIndicator>
	);
}

export function TreeGroup({
	className,
	...props
}: ComponentProps<typeof UiTreeGroup> & { className?: string }) {
	return <UiTreeGroup {...props} className={cn("flex flex-col gap-0.5", className)} />;
}
