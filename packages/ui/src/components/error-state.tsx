"use client";

import { CircleAlert } from "lucide-react";
import { useState, type HTMLAttributes, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import { TextLink } from "./text-link.tsx";

export const errorStateMessages = {
	retry: "Retry",
	details: "Details",
};

export type ErrorStateMessages = typeof errorStateMessages;

export interface ErrorStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
	title: ReactNode;
	description?: ReactNode;
	details?: ReactNode;
	onRetry?: () => void;
	variant?: "row" | "block";
	labels?: Partial<ErrorStateMessages>;
}

export function ErrorState({
	title,
	description,
	details,
	onRetry,
	variant = "block",
	labels,
	className,
	...rest
}: ErrorStateProps) {
	const t = useMessages("errorState", errorStateMessages, labels);
	const [showDetails, setShowDetails] = useState(false);

	if (variant === "row") {
		return (
			<div
				{...rest}
				role="alert"
				className={cn("flex flex-col gap-2 p-4", className)}
			>
				<div className="flex items-center gap-3">
					<CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
					<div className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
						<div className="text-base font-medium text-ink">{title}</div>
						{description != null ? (
							<div className="text-sm text-muted-foreground">{description}</div>
						) : null}
					</div>
					{details != null ? (
						<TextLink
							aria-expanded={showDetails}
							onClick={() => setShowDetails((prev) => !prev)}
						>
							{t("details")}
						</TextLink>
					) : null}
					{onRetry ? (
						<Button size="sm" variant="secondary" onClick={onRetry}>
							{t("retry")}
						</Button>
					) : null}
				</div>
				{showDetails && details != null ? (
					<pre className="max-h-48 overflow-auto rounded-md bg-sunk p-3 font-mono text-xs text-ink-soft whitespace-pre-wrap wrap-anywhere">
						{details}
					</pre>
				) : null}
			</div>
		);
	}

	return (
		<div
			{...rest}
			role="alert"
			className={cn(
				"flex flex-col items-center justify-center gap-3 p-6 text-center",
				className,
			)}
		>
			<CircleAlert aria-hidden="true" className="size-6 shrink-0 text-destructive" />
			<div className="flex min-w-0 max-w-full flex-col items-center gap-1 wrap-anywhere">
				<div className="text-base font-semibold text-ink">{title}</div>
				{description != null ? (
					<p className="max-w-[280px] text-sm text-muted-foreground">{description}</p>
				) : null}
			</div>
			<div className="flex flex-wrap items-center justify-center gap-2">
				{onRetry ? (
					<Button size="sm" variant="secondary" onClick={onRetry}>
						{t("retry")}
					</Button>
				) : null}
				{details != null ? (
					<TextLink
						aria-expanded={showDetails}
						onClick={() => setShowDetails((prev) => !prev)}
					>
						{t("details")}
					</TextLink>
				) : null}
			</div>
			{showDetails && details != null ? (
				<pre className="max-h-48 w-full max-w-md overflow-auto rounded-md bg-sunk p-3 text-start font-mono text-xs text-ink-soft whitespace-pre-wrap wrap-anywhere">
					{details}
				</pre>
			) : null}
		</div>
	);
}
