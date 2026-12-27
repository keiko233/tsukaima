import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface TagProps extends HTMLAttributes<HTMLSpanElement> {
	children: ReactNode;
	mono?: boolean;
}

export function Tag({ children, mono = false, className, ...rest }: TagProps) {
	return (
		<span
			{...rest}
			className={cn(
				"inline-flex h-5 shrink-0 items-center rounded-sm bg-sunk px-1.5 text-xs whitespace-nowrap text-muted-foreground",
				mono && "font-mono",
				className,
			)}
		>
			{children}
		</span>
	);
}
