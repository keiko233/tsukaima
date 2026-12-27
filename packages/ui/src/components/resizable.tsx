"use client";

import {
	Resizable as UiResizable,
	ResizableHandle as UiResizableHandle,
	ResizablePanel as UiResizablePanel,
	type ResizableLayoutChangeDetails,
	type ResizableLayoutCommitDetails,
} from "@ui-sdk/react/resizable";
import type { ComponentProps } from "react";
import { cn } from "../lib/utils.ts";

export {
	UiResizable as Resizable,
	UiResizablePanel as ResizablePanel,
	type ResizableLayoutChangeDetails,
	type ResizableLayoutCommitDetails,
};

export interface ResizableHandleProps extends ComponentProps<typeof UiResizableHandle> {
	className?: string;
}

/**
 * Resizable divider (C-RSZ-01, M8): renders a 1px border line at rest inside a 5px hit area,
 * shifting to `bg-line2` on hover, focus-visible, and drag.
 */
export function ResizableHandle({ className, ...props }: ResizableHandleProps) {
	return (
		<UiResizableHandle
			{...props}
			className={cn(
				"group relative z-10 shrink-0 bg-transparent transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring",
				"data-[orientation=horizontal]:-mx-[2px] data-[orientation=horizontal]:w-[5px] data-[orientation=horizontal]:cursor-col-resize",
				"data-[orientation=vertical]:-my-[2px] data-[orientation=vertical]:h-[5px] data-[orientation=vertical]:cursor-row-resize",
				"before:pointer-events-none before:absolute before:bg-border before:content-[''] before:transition-colors before:duration-120",
				"data-[orientation=horizontal]:before:inset-y-0 data-[orientation=horizontal]:before:left-1/2 data-[orientation=horizontal]:before:w-px data-[orientation=horizontal]:before:-translate-x-1/2",
				"data-[orientation=vertical]:before:inset-x-0 data-[orientation=vertical]:before:top-1/2 data-[orientation=vertical]:before:h-px data-[orientation=vertical]:before:-translate-y-1/2",
				"hover:before:bg-line2 focus-visible:before:bg-line2 data-dragging:before:bg-line2",
				"hover:bg-line2 focus-visible:bg-line2 data-dragging:bg-line2",
				className,
			)}
		/>
	);
}
