"use client";

import { type HTMLAttributes, useEffect, useState } from "react";
import { cn } from "../lib/utils.ts";

export interface KbdProps extends HTMLAttributes<HTMLElement> {
	keys: string;
}

function isApplePlatform(): boolean {
	if (typeof navigator === "undefined") return false;
	const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
	const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent;
	return /mac|iphone|ipad|ipod/i.test(platform);
}

function formatKeys(keys: string, apple: boolean): string {
	return keys
		.split(/\s*\+\s*|\s+/)
		.filter(Boolean)
		.map((part) => {
			if (part === "Ctrl" || part === "Mod") return apple ? "⌘" : "Ctrl";
			if (part === "Alt") return apple ? "⌥" : "Alt";
			if (part === "Shift") return apple ? "⇧" : "Shift";
			if (part === "Enter") return apple ? "↵" : "Enter";
			return part;
		})
		.join(apple ? "" : " ");
}

export function Kbd({ keys, className, ...rest }: KbdProps) {
	const [apple, setApple] = useState(false);

	useEffect(() => {
		setApple(isApplePlatform());
	}, []);

	return (
		<kbd
			{...rest}
			className={cn(
				"inline-flex h-5 shrink-0 items-center rounded-sm bg-sunk px-1.5 font-mono text-xs text-muted-foreground touch:hidden",
				className,
			)}
		>
			{formatKeys(keys, apple)}
		</kbd>
	);
}
