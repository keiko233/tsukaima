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

const TOAST_REGION_CLASS = cn(
	"pointer-events-none fixed z-70 w-[calc(100vw-2rem)] max-w-[28rem] outline-none",
	"[--toast-gap:0.625rem]",
	"[&>[data-slot=toast-list]]:relative [&>[data-slot=toast-list]]:m-0 [&>[data-slot=toast-list]]:w-full [&>[data-slot=toast-list]]:list-none [&>[data-slot=toast-list]]:p-0",
	"[&>[data-slot=toast-list]]:[height:calc(var(--toast-stack-height,0px)+max(var(--toast-count,1)-1,0)*var(--toast-gap))]",
	"[&>[data-slot=toast-list]]:transition-[height] [&>[data-slot=toast-list]]:duration-260 [&>[data-slot=toast-list]]:ease-out",
	// Keep the sole leaving toast anchored to the bottom edge instead of riding height down to 0.
	"[&>[data-slot=toast-list]:not(:has(>[data-slot=toast]:not([data-ending-style])))]:h-0",
	"[&>[data-slot=toast-list]:not(:has(>[data-slot=toast]:not([data-ending-style])))]:transition-none",
	"[&>[data-slot=toast-list]:not(:has(>[data-slot=toast]:not([data-ending-style])))>[data-slot=toast]]:top-auto",
	"[&>[data-slot=toast-list]:not(:has(>[data-slot=toast]:not([data-ending-style])))>[data-slot=toast]]:bottom-0",
	"motion-reduce:[&>[data-slot=toast-list]]:transition-none",
);

const TOAST_ITEM_CLASS = cn(
	"pointer-events-auto absolute inset-x-0 top-0 z-10 mx-auto flex min-h-12 w-fit max-w-full items-center gap-3 rounded-xl bg-primary py-2.5 ps-4 text-primary-foreground shadow-floating outline-none select-none",
	"[--toast-y:calc(var(--toast-offset,0px)+var(--toast-index,0)*var(--toast-gap,0.625rem))]",
	"[--toast-enter-y:0px] [--toast-exit-x:0px]",
	"[translate:calc(var(--toast-swipe-x,0px)+var(--toast-exit-x))_calc(var(--toast-y)+var(--toast-swipe-y,0px)+var(--toast-enter-y))]",
	"scale-100 opacity-100",
	"transition-[translate,scale,opacity] duration-260 ease-out",
	"data-starting-style:scale-95 data-starting-style:opacity-0 data-starting-style:transition-none data-starting-style:[--toast-enter-y:14px]",
	"data-ending-style:pointer-events-none data-ending-style:z-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-200 data-ending-style:ease-in-out data-ending-style:[--toast-enter-y:8px]",
	"data-ending-style:data-[swipe-direction=down]:[--toast-enter-y:100%]",
	"data-ending-style:data-[swipe-direction=up]:[--toast-enter-y:-100%]",
	"data-ending-style:data-[swipe-direction=left]:[--toast-exit-x:-100%]",
	"data-ending-style:data-[swipe-direction=right]:[--toast-exit-x:100%]",
	"data-swiping:transition-none",
	"motion-reduce:transition-opacity motion-reduce:data-starting-style:scale-100 motion-reduce:data-starting-style:[--toast-enter-y:0px] motion-reduce:data-ending-style:scale-100 motion-reduce:data-ending-style:[--toast-enter-y:0px]",
);

function ToastItemView({
	data,
	dismissLabel,
}: {
	data: ToastData<ReactNode>;
	dismissLabel: string;
}) {
	const isError = data.type === "error";
	const isLoading = data.type === "loading";
	const hasAction = data.action !== undefined;
	const hasVisibleTrailing = hasAction || isError;
	const hasClose = isError || Boolean(data.dismissible);

	return (
		<UiToast
			className={cn(
				TOAST_ITEM_CLASS,
				hasVisibleTrailing
					? "pe-2"
					: "pe-4 has-[>[data-slot=toast-close]:focus-visible]:pe-2",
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
			<div className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
				<UiToastTitle className="text-base font-medium leading-snug text-primary-foreground" />
				{data.description !== undefined && data.description !== data.title ? (
					<UiToastDescription className="text-sm leading-snug text-primary-foreground" />
				) : null}
			</div>
			{hasVisibleTrailing ? (
				<div className="ms-1 flex shrink-0 items-center gap-1 touch:gap-2">
					{hasAction ? (
						<UiToastAction className="inline-flex h-8 shrink-0 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 text-sm font-semibold whitespace-nowrap text-primary-foreground underline underline-offset-3 transition-opacity duration-120 hover:opacity-75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-45" />
					) : null}
					{hasClose ? (
						<UiToastClose
							aria-label={dismissLabel}
							className={cn(
								"inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-primary-foreground transition-opacity duration-120 hover:opacity-75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
								!isError && "sr-only focus-visible:not-sr-only",
							)}
						>
							<X aria-hidden="true" className="size-4" />
						</UiToastClose>
					) : null}
				</div>
			) : hasClose ? (
				<UiToastClose
					aria-label={dismissLabel}
					className="sr-only inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-primary-foreground transition-opacity duration-120 hover:opacity-75 focus-visible:not-sr-only focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
				>
					<X aria-hidden="true" className="size-4" />
				</UiToastClose>
			) : null}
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
				className={TOAST_REGION_CLASS}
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
