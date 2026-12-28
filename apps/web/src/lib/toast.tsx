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
	return error instanceof Error ? error.message : String(error);
}

export function ToastProvider({ children }: { children: ReactNode }) {
	return <UiToastProvider>{children}</UiToastProvider>;
}
