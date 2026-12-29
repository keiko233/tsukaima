"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { TextLink } from "./text-link.tsx";

export const preferenceRowMessages = {
	resetToDefault: "Reset to default",
};

export type PreferenceRowMessages = typeof preferenceRowMessages;

export interface PreferenceRowModified {
	text: string;
	onReset?: () => void;
}

export interface PreferenceRowProps extends HTMLAttributes<HTMLDivElement> {
	label: ReactNode;
	hint?: ReactNode;
	htmlFor?: string;
	labelId?: string;
	hintId?: string;
	modified?: PreferenceRowModified;
	align?: "center" | "start";
	/**
	 * Keep the control beside the label at any width. A lone switch already does; set this for
	 * other small controls, such as one icon button.
	 */
	inline?: boolean;
	labels?: Partial<PreferenceRowMessages>;
	children?: ReactNode;
}

export function PreferenceRow({
	label,
	hint,
	htmlFor,
	labelId,
	hintId,
	modified,
	align = "center",
	inline = false,
	labels,
	children,
	className,
	...rest
}: PreferenceRowProps) {
	const t = useMessages("preferenceRow", preferenceRowMessages, labels);

	return (
		<div
			{...rest}
			className={cn(
				"preference-row @container border-b border-border px-4 py-3 last:border-b-0 max-md:py-2.5 max-md:[&:has([role=switch])]:py-3",
				className,
			)}
		>
			<div
				className={cn(
					"flex flex-col gap-2 @min-[34rem]:flex-row @min-[34rem]:justify-between @min-[34rem]:gap-6",
					align === "start" ? "@min-[34rem]:items-start" : "@min-[34rem]:items-center",
					// Stacking is for wide controls; a switch under its label reads as a stray. A row that
					// pairs the switch with a select stays stacked.
					"[&:has([data-slot=control]_[role=switch]):not(:has([role=combobox]))]:flex-row [&:has([data-slot=control]_[role=switch]):not(:has([role=combobox]))]:items-center [&:has([data-slot=control]_[role=switch]):not(:has([role=combobox]))]:justify-between",
					inline && "flex-row items-center justify-between",
				)}
			>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
					<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
						{htmlFor === undefined ? (
							<div id={labelId} className="text-base font-medium text-ink">
								{label}
							</div>
						) : (
							<label
								id={labelId}
								htmlFor={htmlFor}
								className="text-base font-medium text-ink"
							>
								{label}
							</label>
						)}
						{modified ? (
							<span className="inline-flex items-center gap-1.5 text-xs font-medium text-accent-ink">
								<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent-ink" />
								<span>{modified.text}</span>
								{modified.onReset ? (
									<TextLink onClick={modified.onReset}>{t("resetToDefault")}</TextLink>
								) : null}
							</span>
						) : null}
					</div>
					{hint != null ? (
						<div id={hintId} className="text-xs wrap-anywhere text-muted-foreground">
							{hint}
						</div>
					) : null}
				</div>
				{children != null ? (
					<div
						data-slot="control"
						className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 @min-[34rem]:justify-end"
					>
						{children}
					</div>
				) : null}
			</div>
		</div>
	);
}
