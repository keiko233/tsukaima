"use client";

import { Avatar as UiAvatar, AvatarFallback, AvatarImage } from "@ui-sdk/react/avatar";
import type { HTMLAttributes } from "react";
import { cn } from "../lib/utils.ts";

export type AvatarSize = 24 | 28 | 32 | 36 | 40 | 48;

export interface AvatarProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
	name: string;
	src?: string;
	size?: AvatarSize;
	shape?: "circle" | "square";
	assistant?: boolean;
	decorative?: boolean;
}

const SIZE_CLASS: Record<AvatarSize, string> = {
	24: "size-6 text-xs",
	28: "size-7 text-xs",
	32: "size-8 text-xs",
	36: "size-9 text-base",
	40: "size-10 text-base",
	48: "size-12 text-base",
};

function firstGrapheme(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return "?";
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		const segment = new Intl.Segmenter(undefined, { granularity: "grapheme" })
			.segment(trimmed)[Symbol.iterator]()
			.next().value;
		return (segment?.segment ?? trimmed.slice(0, 1)).toUpperCase();
	}
	return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

export function Avatar({
	name,
	src,
	size = 32,
	shape = "circle",
	assistant = false,
	decorative = false,
	className,
	"aria-hidden": ariaHidden,
	...rest
}: AvatarProps) {
	const hidden = decorative || ariaHidden === true || ariaHidden === "true";

	if (assistant) {
		return (
			<span
				{...rest}
				role={hidden ? undefined : "img"}
				aria-label={hidden ? undefined : name}
				aria-hidden={hidden ? true : undefined}
				className={cn(
					"inline-flex shrink-0 items-center justify-center rounded-lg bg-primary font-semibold text-primary-foreground select-none",
					SIZE_CLASS[size],
					className,
				)}
			>
				ts
			</span>
		);
	}

	return (
		<UiAvatar
			{...rest}
			role={hidden ? undefined : "img"}
			aria-label={hidden ? undefined : name}
			aria-hidden={hidden ? true : undefined}
			className={cn(
				"relative inline-flex shrink-0 items-center justify-center overflow-hidden bg-hover font-semibold text-ink-soft select-none",
				shape === "square" ? "rounded-lg" : "rounded-full",
				SIZE_CLASS[size],
				className,
			)}
		>
			{src ? (
				<AvatarImage
					src={src}
					alt={hidden ? "" : name}
					className="size-full object-cover"
				/>
			) : null}
			<AvatarFallback className="inline-flex size-full items-center justify-center">
				{firstGrapheme(name)}
			</AvatarFallback>
		</UiAvatar>
	);
}
