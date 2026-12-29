"use client";

import {
	cloneElement,
	isValidElement,
	type HTMLAttributes,
	type ReactElement,
	type ReactNode,
} from "react";
import { cn } from "../lib/utils.ts";

export type ListRowVariant = "item" | "nav" | "page";

export interface ListRowProps extends Omit<HTMLAttributes<HTMLLIElement>, "title"> {
	variant?: ListRowVariant;
	leading?: ReactNode;
	title: ReactNode;
	description?: ReactNode;
	/** Default `1` truncates description to one line; `"auto"` lets rich descriptions apply their own clamping/wrapping. */
	descriptionLines?: 1 | "auto";
	meta?: ReactNode;
	status?: ReactNode;
	selected?: boolean;
	/** Link or button element that covers the row; actions remain siblings of it (C-ROW-05). */
	render?: ReactElement;
	actions?: ReactNode;
}

export function ListRowIconTile({
	icon,
	className,
}: {
	icon: ReactNode;
	className?: string;
}) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"grid size-8 shrink-0 place-items-center rounded-lg bg-sunk text-ink-soft [&>svg]:size-4",
				className,
			)}
		>
			{icon}
		</span>
	);
}

export function ListRow({
	variant = "item",
	leading,
	title,
	description,
	descriptionLines = 1,
	meta,
	status,
	selected = false,
	render,
	actions,
	className,
	...rest
}: ListRowProps) {
	const isNav = variant === "nav";
	const isPage = variant === "page";

	const innerContent = isNav ? (
		<>
			{leading ? (
				<span
					aria-hidden="true"
					className={cn(
						"inline-flex shrink-0 items-center justify-center [&>svg]:size-4",
						selected ? "text-accent-ink" : "text-muted-foreground",
					)}
				>
					{leading}
				</span>
			) : null}
			<span className="min-w-0 flex-1 truncate">{title}</span>
			{meta != null ? (
				<span className="shrink-0 text-xs text-muted-foreground tabular-nums">{meta}</span>
			) : null}
			{status != null ? <span className="shrink-0">{status}</span> : null}
		</>
	) : (
		<>
			{leading != null ? (
				<span className="inline-flex shrink-0 items-center justify-center">{leading}</span>
			) : null}
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex min-w-0 items-baseline justify-between gap-2">
					<span
						className={cn(
							"min-w-0 truncate text-ink",
							isPage ? "text-base font-medium" : "text-sm font-semibold max-md:text-base",
						)}
					>
						{title}
					</span>
					{meta != null ? (
						<span className="shrink-0 text-end text-xs text-muted-foreground tabular-nums">
							{meta}
						</span>
					) : null}
				</span>
				{description != null ? (
					<span
						className={cn(
							"text-xs text-muted-foreground max-md:text-sm",
							descriptionLines === "auto" ? "min-w-0" : "truncate",
						)}
					>
						{description}
					</span>
				) : null}
			</span>
			{status != null ? <span className="inline-flex shrink-0 items-center">{status}</span> : null}
		</>
	);

	const interactiveBaseClass = cn(
		"flex w-full min-w-0 flex-1 items-center text-start transition-colors duration-120",
		"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
		"touch:after:hidden",
		isNav && "h-9 gap-2.5 rounded-lg px-2.5 text-sm touch:h-11",
		isNav && (selected ? "font-medium text-accent-ink" : "text-ink-soft"),
		!isNav && !isPage && "gap-2.5 rounded-lg p-2 max-md:min-h-14 max-md:px-4",
		isPage && "min-h-15 gap-3 px-6 py-2 max-md:min-h-14 max-md:px-4",
	);

	const surfaceClass = cn(
		"relative flex w-full min-w-0 items-center",
		isNav && "rounded-lg",
		!isNav && !isPage && "rounded-lg max-md:rounded-none max-md:border-b max-md:border-border",
		isPage && "border-b border-border",
		selected ? "bg-accent-soft" : "hover:bg-hover",
		className,
	);

	const renderElement =
		render && isValidElement(render)
			? cloneElement(
					render as ReactElement<{
						className?: string;
						children?: ReactNode;
						"aria-current"?: "page" | "true" | undefined;
					}>,
					{
						className: cn(
							interactiveBaseClass,
							(render.props as { className?: string }).className,
						),
						"aria-current": selected
							? ((render.props as { "aria-current"?: "page" | "true" })["aria-current"] ??
								(isNav ? "page" : "true"))
							: undefined,
						children: innerContent,
					},
				)
			: null;

	return (
		<li {...rest} data-selected={selected || undefined} className={surfaceClass}>
			{renderElement ?? (
				<div aria-current={selected ? "true" : undefined} className={interactiveBaseClass}>
					{innerContent}
				</div>
			)}
			{actions != null ? (
				<div
					className={cn(
						"flex shrink-0 items-center gap-1 touch:gap-2",
						isPage ? "pe-6 max-md:pe-4" : "pe-2",
					)}
				>
					{actions}
				</div>
			) : null}
		</li>
	);
}
