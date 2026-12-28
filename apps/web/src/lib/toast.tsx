"use client";

import type { ReactNode } from "react";
import {
	ToastProvider as UiToastProvider,
	useOptionalToast,
	useToast,
	type ToastAction,
	type ToastApi,
	type ToastOptions,
	type ToastStatus,
	type ToastUpdatePatch,
} from "@tsukaima/ui/components/toast";

export type { ToastAction, ToastApi, ToastOptions, ToastStatus, ToastUpdatePatch };
export { useOptionalToast, useToast };

export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	if (typeof error === "object" && error !== null) {
		const record = error as { readonly message?: unknown; readonly statusText?: unknown };
		if (typeof record.message === "string" && record.message.trim().length > 0) {
			return record.message;
		}
		if (typeof record.statusText === "string" && record.statusText.trim().length > 0) {
			return record.statusText;
		}
	}
	return String(error);
}

export function ToastProvider({ children }: { children: ReactNode }) {
	return <UiToastProvider>{children}</UiToastProvider>;
}
