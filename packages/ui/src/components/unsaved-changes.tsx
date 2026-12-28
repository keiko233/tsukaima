"use client";

import {
	AlertDialog,
	AlertDialogBackdrop,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { CircleAlert } from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";

export const unsavedChangesMessages = {
	title: "Save changes to “{name}”?",
	body: "{count} changed. Leaving without saving restores the previous values.",
	saveAndLeave: "Save and leave",
	dontSave: "Don't save",
	stayHere: "Stay here",
	saveFailed: "Could not save changes. Please fix any issues and try again.",
};

export type UnsavedChangesMessages = typeof unsavedChangesMessages;

export interface UnsavedChangesEntry {
	dirty: boolean;
	name: string;
	count: number;
	save: () => Promise<boolean>;
	discard: () => void;
}

export interface UnsavedRegistry {
	entries: Map<string, UnsavedChangesEntry>;
	set: (id: string, entry: UnsavedChangesEntry) => void;
	delete: (id: string) => void;
	getDirtyEntries: () => UnsavedChangesEntry[];
	getDirtyEntriesWithIds: () => [string, UnsavedChangesEntry][];
	markClean: (ids: readonly string[]) => void;
	hasDirty: () => boolean;
}

export function createUnsavedRegistry(): UnsavedRegistry {
	const entries = new Map<string, UnsavedChangesEntry>();
	return {
		entries,
		set(id, entry) {
			entries.set(id, entry);
		},
		delete(id) {
			entries.delete(id);
		},
		getDirtyEntries() {
			const dirty: UnsavedChangesEntry[] = [];
			for (const entry of entries.values()) {
				if (entry.dirty) dirty.push(entry);
			}
			return dirty;
		},
		getDirtyEntriesWithIds() {
			const dirty: [string, UnsavedChangesEntry][] = [];
			for (const [id, entry] of entries.entries()) {
				if (entry.dirty) dirty.push([id, entry]);
			}
			return dirty;
		},
		markClean(ids) {
			for (const id of ids) {
				const entry = entries.get(id);
				if (entry !== undefined) {
					entries.set(id, { ...entry, dirty: false, count: 0 });
				}
			}
		},
		hasDirty() {
			for (const entry of entries.values()) {
				if (entry.dirty) return true;
			}
			return false;
		},
	};
}

export interface UnsavedChangesDialogProps {
	open: boolean;
	name: string;
	count: number;
	saving?: boolean;
	error?: string | null;
	labels?: Partial<UnsavedChangesMessages>;
	onSaveAndLeave: () => Promise<void> | void;
	onDiscardAndLeave: () => void;
	onStay: () => void;
}

export function UnsavedChangesDialog({
	open,
	name,
	count,
	saving = false,
	error = null,
	labels,
	onSaveAndLeave,
	onDiscardAndLeave,
	onStay,
}: UnsavedChangesDialogProps) {
	const t = useMessages("unsavedChanges", unsavedChangesMessages, labels);
	const stayRef = useRef<HTMLButtonElement>(null);

	return (
		<AlertDialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !saving) onStay();
			}}
			dismissible={!saving}
		>
			<AlertDialogBackdrop className="fixed inset-0 z-50 bg-scrim transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0" />
			<AlertDialogContent
				initialFocus={() => stayRef.current}
				className={cn(
					"fixed inset-0 z-50 m-auto flex h-fit max-h-[calc(100dvh-3rem)] w-[calc(100%-3rem)] max-w-confirm flex-col gap-4 overflow-auto rounded-2xl border border-border bg-card p-5 text-ink shadow-overlay outline-none",
					"transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
				)}
			>
				<div className="flex flex-col gap-1">
					<AlertDialogTitle className="text-lg font-semibold text-ink">
						{t("title", { name })}
					</AlertDialogTitle>
					<AlertDialogDescription className="text-base text-muted-foreground">
						{t("body", { count })}
					</AlertDialogDescription>
					{error !== null ? (
						<p
							role="alert"
							className="mt-2 inline-flex items-start gap-1.5 text-sm text-destructive"
						>
							<CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
							<span>{error}</span>
						</p>
					) : null}
				</div>
				<div className="flex flex-wrap items-center justify-start gap-2">
					<Button
						variant="primary"
						loading={saving}
						onClick={() => void onSaveAndLeave()}
					>
						{t("saveAndLeave")}
					</Button>
					<Button variant="secondary" disabled={saving} onClick={onDiscardAndLeave}>
						{t("dontSave")}
					</Button>
					<AlertDialogClose
						render={
							<Button ref={stayRef} variant="ghost" disabled={saving}>
								{t("stayHere")}
							</Button>
						}
					/>
				</div>
			</AlertDialogContent>
		</AlertDialog>
	);
}

interface PendingLeave {
	proceed: () => void;
	cancel?: () => void;
}

interface UnsavedChangesContextValue {
	dirty: boolean;
	hasDirty: () => boolean;
	register: (id: string, entry: UnsavedChangesEntry) => void;
	unregister: (id: string) => void;
	run: (leave: () => void) => void;
	prompt: (options: { proceed: () => void; cancel?: () => void }) => void;
}

const UnsavedChangesContext = createContext<UnsavedChangesContextValue | null>(null);

export interface UnsavedChangesProviderProps {
	labels?: Partial<UnsavedChangesMessages>;
	children: ReactNode;
}

export function UnsavedChangesProvider({ labels, children }: UnsavedChangesProviderProps) {
	const t = useMessages("unsavedChanges", unsavedChangesMessages, labels);
	const registryRef = useRef<UnsavedRegistry | null>(null);
	if (registryRef.current === null) registryRef.current = createUnsavedRegistry();
	const [dirtyCount, setDirtyCount] = useState(0);
	const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const syncDirtyCount = useCallback(() => {
		const list = registryRef.current?.getDirtyEntries() ?? [];
		setDirtyCount(list.length);
	}, []);

	const register = useCallback(
		(id: string, entry: UnsavedChangesEntry) => {
			registryRef.current?.set(id, entry);
			syncDirtyCount();
		},
		[syncDirtyCount],
	);

	const unregister = useCallback(
		(id: string) => {
			registryRef.current?.delete(id);
			syncDirtyCount();
		},
		[syncDirtyCount],
	);

	const prompt = useCallback((options: { proceed: () => void; cancel?: () => void }) => {
		if (!registryRef.current?.hasDirty()) {
			options.proceed();
			return;
		}
		setError(null);
		setPendingLeave(options);
	}, []);

	const run = useCallback(
		(leave: () => void) => {
			prompt({ proceed: leave });
		},
		[prompt],
	);

	const dirtyEntries = pendingLeave ? (registryRef.current?.getDirtyEntries() ?? []) : [];
	const primary = dirtyEntries[0];
	const totalChanges = dirtyEntries.reduce((sum, entry) => sum + entry.count, 0);

	const handleStay = useCallback(() => {
		const cancel = pendingLeave?.cancel;
		setPendingLeave(null);
		setError(null);
		cancel?.();
	}, [pendingLeave]);

	const handleDiscardAndLeave = useCallback(() => {
		const registry = registryRef.current;
		const handled = registry?.getDirtyEntriesWithIds() ?? [];
		for (const [, entry] of handled) {
			entry.discard();
		}
		registry?.markClean(handled.map(([id]) => id));
		const proceed = pendingLeave?.proceed;
		setPendingLeave(null);
		setError(null);
		syncDirtyCount();
		proceed?.();
	}, [pendingLeave, syncDirtyCount]);

	const handleSaveAndLeave = useCallback(async () => {
		const registry = registryRef.current;
		const handled = registry?.getDirtyEntriesWithIds() ?? [];
		setSaving(true);
		setError(null);
		try {
			for (const [, entry] of handled) {
				const ok = await entry.save();
				if (ok !== true) {
					setError(t("saveFailed"));
					return;
				}
			}
			registry?.markClean(handled.map(([id]) => id));
			const proceed = pendingLeave?.proceed;
			setPendingLeave(null);
			syncDirtyCount();
			proceed?.();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSaving(false);
		}
	}, [pendingLeave, syncDirtyCount, t]);

	const hasDirty = useCallback(() => registryRef.current?.hasDirty() ?? false, []);

	const value = useMemo<UnsavedChangesContextValue>(
		() => ({ dirty: dirtyCount > 0, hasDirty, register, unregister, run, prompt }),
		[dirtyCount, hasDirty, prompt, register, run, unregister],
	);

	return (
		<UnsavedChangesContext.Provider value={value}>
			{children}
			<UnsavedChangesDialog
				open={pendingLeave !== null && primary !== undefined}
				name={primary?.name ?? ""}
				count={totalChanges}
				saving={saving}
				error={error}
				{...(labels === undefined ? {} : { labels })}
				onSaveAndLeave={handleSaveAndLeave}
				onDiscardAndLeave={handleDiscardAndLeave}
				onStay={handleStay}
			/>
		</UnsavedChangesContext.Provider>
	);
}

export function useUnsavedChanges(entry: UnsavedChangesEntry): void {
	const ctx = useContext(UnsavedChangesContext);
	const id = useId();
	const entryRef = useRef(entry);
	entryRef.current = entry;

	const register = ctx?.register;
	const unregister = ctx?.unregister;

	useEffect(() => {
		if (!register || !unregister) return;
		register(id, {
			dirty: entry.dirty,
			name: entry.name,
			count: entry.count,
			save: () => entryRef.current.save(),
			discard: () => entryRef.current.discard(),
		});
		return () => unregister(id);
	}, [entry.count, entry.dirty, entry.name, id, register, unregister]);
}

export function useUnsavedGuard(): { run: (leave: () => void) => void } {
	const ctx = useContext(UnsavedChangesContext);
	const run = useCallback(
		(leave: () => void) => {
			if (!ctx) {
				leave();
				return;
			}
			ctx.run(leave);
		},
		[ctx],
	);
	return { run };
}

export function useUnsavedChangesController(): {
	dirty: boolean;
	hasDirty: () => boolean;
	prompt: (options: { proceed: () => void; cancel?: () => void }) => void;
} {
	const ctx = useContext(UnsavedChangesContext);
	return {
		dirty: ctx?.dirty ?? false,
		hasDirty: ctx?.hasDirty ?? (() => false),
		prompt: ctx?.prompt ?? ((options) => options.proceed()),
	};
}
