"use client";

import { ArrowLeft } from "lucide-react";
import { Fragment, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";

export interface PageHeaderBack {
	label: string;
	onBack: () => void;
}

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
	title: ReactNode;
	meta?: readonly ReactNode[];
	actions?: ReactNode;
	back?: PageHeaderBack;
	headingLevel?: 1 | 2;
	/** Top-level compact list headers render at text-xl with no back button (C-PH-02). */
	list?: boolean;
}

export function PageHeader({
	title,
	meta,
	actions,
	back,
	headingLevel = 1,
	list = false,
	className,
	...rest
}: PageHeaderProps) {
	const Heading = headingLevel === 1 ? "h1" : "h2";
	const metaItems = meta?.filter((item) => item !== null && item !== undefined && item !== false);

	return (
		<header
			{...rest}
			className={cn(
				"flex min-h-14 shrink-0 items-center justify-between gap-4 border-b border-border px-6 py-2",
				"max-md:min-h-15 max-md:gap-2 max-md:px-1",
				className,
			)}
		>
			<div className={cn("flex min-w-0 flex-1 items-center gap-2", list && "max-md:ps-3")}>
				{back && !list ? (
					<IconButton
						label={back.label}
						onClick={back.onBack}
						icon={<ArrowLeft aria-hidden="true" />}
						className="shrink-0 max-md:size-11"
					/>
				) : null}
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<Heading
						className={cn(
							"truncate font-semibold text-ink",
							list ? "text-lg max-md:text-xl" : "min-w-[8ch] text-lg",
						)}
					>
						{title}
					</Heading>
					{metaItems && metaItems.length > 0 ? (
						<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
							{metaItems.map((item, index) => (
								<Fragment key={index}>
									{index > 0 ? (
										<span aria-hidden="true" className="select-none text-muted-foreground">
											·
										</span>
									) : null}
									<span className="inline-flex min-w-0 items-center gap-1">{item}</span>
								</Fragment>
							))}
						</div>
					) : null}
				</div>
			</div>
			{actions != null ? (
				<div className="flex shrink-0 items-center gap-2 max-md:gap-1">{actions}</div>
			) : null}
		</header>
	);
}
