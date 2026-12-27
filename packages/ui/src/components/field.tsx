"use client";

import {
	Field as UiField,
	FieldDescription,
	FieldError,
	FieldLabel,
} from "@ui-sdk/react/field";
import { CircleAlert } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export const fieldMessages = {
	required: "(required)",
};

export type FieldMessages = typeof fieldMessages;

export interface FieldProps {
	label: ReactNode;
	hint?: ReactNode;
	error?: ReactNode;
	required?: boolean;
	className?: string;
	labels?: Partial<FieldMessages>;
	children: ReactElement;
}

export function Field({
	label,
	hint,
	error,
	required = false,
	className,
	labels,
	children,
}: FieldProps) {
	const t = useMessages("field", fieldMessages, labels);
	const hasError = error !== undefined && error !== null && error !== false && error !== "";

	return (
		<UiField
			{...(hasError ? { invalid: true } : {})}
			className={cn("flex flex-col gap-1.5", className)}
		>
			<FieldLabel className="text-sm font-medium text-ink">
				{label}
				{required ? (
					<span className="ms-1 text-xs font-normal text-muted-foreground">{t("required")}</span>
				) : null}
			</FieldLabel>
			{children}
			{hasError ? (
				<FieldError match className="inline-flex items-start gap-1.5 text-sm text-destructive">
					<CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
					<span>{error}</span>
				</FieldError>
			) : hint !== undefined && hint !== null ? (
				<FieldDescription className="text-xs text-muted-foreground">{hint}</FieldDescription>
			) : null}
		</UiField>
	);
}
