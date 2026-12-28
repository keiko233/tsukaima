"use client";

import {
	createToaster,
	Toast as UiToast,
	ToastAction as UiToastAction,
	ToastClose as UiToastClose,
	ToastDescription as UiToastDescription,
	ToastRegion as UiToastRegion,
	ToastTitle as UiToastTitle,
	type ToastData,
	type ToastType,
} from "@ui-sdk/react/toast";
import { CircleAlert, LoaderCircle, X } from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useMemo,
	type ReactNode,
} from "react";
import { getBottomChromeOffsetCss } from "../lib/bottom-chrome.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export const toastMessages = {
	undo: "Undo",
	dismiss: "Dismiss",
	regionLabel: "Notifications",
};

export type ToastMessages = typeof toastMessages;

export type ToastStatus = "success" | "error" | "info" | "loading";

export const TOAST_MAX_VISIBLE = 3;

export const TOAST_DURATIONS = {
	undo: 8000,
	success: 4000,
	info: 4000,
	default: 4000,
	error: Number.POSITIVE_INFINITY,
	loading: Number.POSITIVE_INFINITY,
} as const;

export interface ToastAction {
	label: string;
	onSelect: () => void | Promise<void>;
}

export interface ToastOptions {
	id?: string;
	title: ReactNode;
	description?: ReactNode;
	status?: ToastStatus;
	action?: ToastAction;
	undo?: () => void | Promise<void>;
	duration?: number;
}

export type ToastUpdatePatch = Partial<Omit<ToastOptions, "id">>;

export interface ToastApi {
	show: (options: ToastOptions) => string;
	success: (title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) => string;
	error: (title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) => string;
	info: (title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) => string;
	loading: (title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) => string;
	update: (id: string, patch: ToastUpdatePatch) => void;
	dismiss: (id: string) => void;
}

export function resolveToastDuration(options: {
	status?: ToastStatus | undefined;
	undo?: (() => void | Promise<void>) | undefined;
	duration?: number | undefined;
}): number {
	if (options.duration !== undefined) return options.duration;
	if (options.undo !== undefined) return TOAST_DURATIONS.undo;
	if (options.status === "error") return TOAST_DURATIONS.error;
	if (options.status === "loading") return TOAST_DURATIONS.loading;
	if (options.status === "success") return TOAST_DURATIONS.success;
	if (options.status === "info") return TOAST_DURATIONS.info;
	return TOAST_DURATIONS.default;
}

export interface UndoTimerClock {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface UndoTimerController {
	pause: () => void;
	resume: () => void;
	cancel: () => void;
	getRemainingMs: () => number;
	isPaused: () => boolean;
}

const DEFAULT_CLOCK: UndoTimerClock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle),
};

export function createUndoTimer(
	durationMs: number,
	onExpire: () => void,
	clock: UndoTimerClock = DEFAULT_CLOCK,
): UndoTimerController {
	let remaining = Math.max(0, durationMs);
	let startedAt = clock.now();
	let paused = false;
	let cancelled = false;
	let handle: ReturnType<typeof setTimeout> | null = clock.setTimeout(() => {
		handle = null;
		remaining = 0;
		if (!cancelled) onExpire();
	}, remaining);

	return {
		pause() {
			if (paused || cancelled || handle === null) return;
			clock.clearTimeout(handle);
			handle = null;
			remaining = Math.max(0, remaining - (clock.now() - startedAt));
			paused = true;
		},
		resume() {
			if (!paused || cancelled || remaining <= 0) return;
			paused = false;
			startedAt = clock.now();
			handle = clock.setTimeout(() => {
				handle = null;
				remaining = 0;
				if (!cancelled) onExpire();
			}, remaining);
		},
		cancel() {
			if (cancelled) return;
			cancelled = true;
			if (handle !== null) {
				clock.clearTimeout(handle);
				handle = null;
			}
		},
		getRemainingMs() {
			if (cancelled) return 0;
			if (paused) return remaining;
			return Math.max(0, remaining - (clock.now() - startedAt));
		},
		isPaused: () => paused,
	};
}

function toUiToastType(status: ToastStatus | undefined): ToastType {
	return status ?? "default";
}

const ToastContext = createContext<ToastApi | null>(null);

export interface ToastProviderProps {
	labels?: Partial<ToastMessages>;
	children: ReactNode;
}

function ToastItemView({
	data,
	dismissLabel,
}: {
	data: ToastData<ReactNode>;
	dismissLabel: string;
}) {
	const isError = data.type === "error";
	const isLoading = data.type === "loading";

	return (
		<UiToast
			className={cn(
				"pointer-events-auto flex min-h-12 w-fit min-w-64 max-w-[calc(100vw-2rem)] items-center gap-3 rounded-xl bg-primary py-2 ps-4 pe-2 text-primary-foreground shadow-floating outline-none",
				"transition-opacity duration-160 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
			)}
		>
			{isError ? (
				<CircleAlert aria-hidden="true" className="size-4 shrink-0 text-primary-foreground" />
			) : isLoading ? (
				<LoaderCircle
					aria-hidden="true"
					className="size-4 shrink-0 animate-spin text-primary-foreground"
				/>
			) : null}
			<div className="min-w-0 flex-1">
				<UiToastTitle className="text-base font-medium text-primary-foreground" />
				{data.description !== undefined && data.description !== data.title ? (
					<UiToastDescription className="text-sm text-primary-foreground" />
				) : null}
			</div>
			<div className="flex shrink-0 items-center gap-1">
				<UiToastAction className="inline-flex h-8 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 text-sm font-semibold text-primary-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-45" />
				{isError || data.dismissible ? (
					<UiToastClose
						aria-label={dismissLabel}
						className={cn(
							"inline-flex size-8 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-primary-foreground hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
							!isError && "sr-only focus-visible:not-sr-only",
						)}
					>
						<X aria-hidden="true" className="size-4" />
					</UiToastClose>
				) : null}
			</div>
		</UiToast>
	);
}

export function ToastProvider({ labels, children }: ToastProviderProps) {
	const t = useMessages("toast", toastMessages, labels);
	const toaster = useMemo(
		() => createToaster<ReactNode>({ duration: TOAST_DURATIONS.default }),
		[],
	);

	const show = useCallback(
		(options: ToastOptions): string => {
			const status = options.status;
			const action =
				options.undo !== undefined
					? { label: t("undo"), onAction: () => options.undo?.() }
					: options.action !== undefined
						? { label: options.action.label, onAction: () => options.action?.onSelect() }
						: undefined;
			const duration = resolveToastDuration(options);
			const priority = status === "error" ? "assertive" : "polite";

			return toaster({
				...(options.id === undefined ? {} : { id: options.id }),
				title: options.title,
				...(options.description === undefined ? {} : { description: options.description }),
				type: toUiToastType(status),
				duration,
				priority,
				dismissible: status !== "loading",
				...(action === undefined ? {} : { action }),
			});
		},
		[t, toaster],
	);

	const success = useCallback(
		(title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) =>
			show({ ...options, status: "success", title }),
		[show],
	);
	const error = useCallback(
		(title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) =>
			show({ ...options, status: "error", title }),
		[show],
	);
	const info = useCallback(
		(title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) =>
			show({ ...options, status: "info", title }),
		[show],
	);
	const loading = useCallback(
		(title: ReactNode, options?: Omit<ToastOptions, "status" | "title">) =>
			show({ ...options, status: "loading", title }),
		[show],
	);
	const update = useCallback(
		(id: string, patch: ToastUpdatePatch) => {
			const action =
				patch.undo !== undefined
					? { label: t("undo"), onAction: () => patch.undo?.() }
					: patch.action !== undefined
						? { label: patch.action.label, onAction: () => patch.action?.onSelect() }
						: undefined;
			const hasDurationHint =
				patch.duration !== undefined || patch.status !== undefined || patch.undo !== undefined;

			toaster.update(id, {
				...(patch.title === undefined ? {} : { title: patch.title }),
				...(patch.description === undefined ? {} : { description: patch.description }),
				...(patch.status === undefined ? {} : { type: toUiToastType(patch.status) }),
				...(patch.status === undefined
					? {}
					: { priority: patch.status === "error" ? "assertive" : "polite" }),
				...(patch.status === undefined ? {} : { dismissible: patch.status !== "loading" }),
				...(hasDurationHint ? { duration: resolveToastDuration(patch) } : {}),
				...(action === undefined ? {} : { action }),
			});
		},
		[t, toaster],
	);
	const dismiss = useCallback((id: string) => toaster.dismiss(id), [toaster]);

	const api = useMemo<ToastApi>(
		() => ({ show, success, error, info, loading, update, dismiss }),
		[dismiss, error, info, loading, show, success, update],
	);

	return (
		<ToastContext.Provider value={api}>
			{children}
			<UiToastRegion
				toaster={toaster}
				side="bottom"
				align="center"
				maxVisible={TOAST_MAX_VISIBLE}
				expanded
				aria-label={t("regionLabel")}
				style={{ bottom: getBottomChromeOffsetCss(20) }}
				className="pointer-events-none fixed z-70 flex flex-col items-center gap-2 px-4 outline-none"
			>
				{(data) => <ToastItemView data={data} dismissLabel={t("dismiss")} />}
			</UiToastRegion>
		</ToastContext.Provider>
	);
}

export function useToast(): ToastApi {
	const value = useContext(ToastContext);
	if (value === null) throw new Error("useToast must be used within ToastProvider");
	return value;
}

export function useOptionalToast(): ToastApi | null {
	return useContext(ToastContext);
}
