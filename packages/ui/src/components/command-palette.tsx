"use client";

import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandGroupLabel,
	CommandInput,
	CommandItem,
	CommandItemIcon,
	CommandList,
	CommandStatus,
} from "@ui-sdk/react/command";
import {
	Dialog as UiDialog,
	DialogBackdrop as UiDialogBackdrop,
	DialogContent as UiDialogContent,
	DialogTitle as UiDialogTitle,
} from "@ui-sdk/react/dialog";
import { LoaderCircle, Search, X } from "lucide-react";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	type KeyboardEvent,
	type ReactNode,
	useRef,
} from "react";
import { useCompactViewport } from "../lib/hooks/use-compact.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Chip } from "./chip.tsx";
import { IconButton } from "./icon-button.tsx";
import { Kbd } from "./kbd.tsx";

export type PaletteGroup = "chats" | "tasks" | "settings" | "library" | "contacts" | "commands";
export type PaletteFilter = "all" | "chats" | "tasks" | "settings" | "commands";

export const PALETTE_GROUP_ORDER: readonly PaletteGroup[] = [
	"chats",
	"tasks",
	"settings",
	"library",
	"contacts",
	"commands",
];

export const PALETTE_FILTERS: readonly PaletteFilter[] = [
	"all",
	"chats",
	"tasks",
	"settings",
	"commands",
];

export const commandPaletteMessages = {
	title: "Command palette",
	placeholder: "Search or run a command",
	filterAll: "All",
	filterChats: "Chats",
	filterTasks: "Tasks",
	filterSettings: "Settings",
	filterCommands: "Commands",
	groupChats: "Chats",
	groupTasks: "Tasks and goals",
	groupSettings: "Settings",
	groupLibrary: "Library",
	groupContacts: "Contacts",
	groupCommands: "Commands",
	empty: "No results for “{query}”",
	resultCount: "{count} results",
	loading: "Searching…",
	hintSelect: "Select",
	hintActions: "Actions for selection",
	actionsBack: "Back to results",
	close: "Close",
};

export type CommandPaletteMessages = typeof commandPaletteMessages;

export interface PaletteItemAction {
	id: string;
	label: string;
	disabled?: boolean;
	run: () => void;
}

export interface PaletteItem {
	id: string;
	group: PaletteGroup;
	icon: ReactNode;
	title: string;
	detail?: string;
	actions?: readonly PaletteItemAction[];
	disabled?: boolean;
	/** Provider already matched this item against the query; never filtered out by title/detail. */
	matched?: boolean;
	/** Selecting this item does not close the palette (e.g. retry rows). */
	keepOpen?: boolean;
	run: () => void;
}

export interface CommandPaletteProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	query: string;
	onQueryChange: (query: string) => void;
	items: readonly PaletteItem[];
	loading?: boolean;
	labels?: Partial<CommandPaletteMessages>;
}

export function filterPaletteItems(
	items: readonly PaletteItem[],
	query: string,
	filter: PaletteFilter = "all",
): PaletteItem[] {
	const needle = query.trim().toLowerCase();
	return items.filter((item) => {
		if (filter !== "all" && item.group !== filter) return false;
		if (needle.length === 0 || item.matched === true) return true;
		return (
			item.title.toLowerCase().includes(needle) ||
			(item.detail?.toLowerCase().includes(needle) ?? false)
		);
	});
}

export function groupPaletteItems(
	items: readonly PaletteItem[],
): { group: PaletteGroup; items: PaletteItem[] }[] {
	const byGroup = new Map<PaletteGroup, PaletteItem[]>();
	for (const item of items) {
		const bucket = byGroup.get(item.group);
		if (bucket) bucket.push(item);
		else byGroup.set(item.group, [item]);
	}
	return PALETTE_GROUP_ORDER.flatMap((group) => {
		const list = byGroup.get(group);
		return list && list.length > 0 ? [{ group, items: list }] : [];
	});
}

/**
 * Rows from slower groups arrive above the first ones, so the highlight follows the first item
 * until the operator moves it (C-PAL-02).
 */
export function resolvePaletteHighlight(
	ids: readonly string[],
	previous: string | null,
	moved: boolean,
): string | null {
	if (moved && previous !== null && ids.includes(previous)) return previous;
	return ids[0] ?? null;
}

const HIGHLIGHT_KEYS = new Set(["ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp"]);

const FILTER_LABEL_KEY: Record<PaletteFilter, keyof CommandPaletteMessages> = {
	all: "filterAll",
	chats: "filterChats",
	tasks: "filterTasks",
	settings: "filterSettings",
	commands: "filterCommands",
};

const GROUP_LABEL_KEY: Record<PaletteGroup, keyof CommandPaletteMessages> = {
	chats: "groupChats",
	tasks: "groupTasks",
	settings: "groupSettings",
	library: "groupLibrary",
	contacts: "groupContacts",
	commands: "groupCommands",
};

export function CommandPalette({
	open,
	onOpenChange,
	query,
	onQueryChange,
	items,
	loading = false,
	labels,
}: CommandPaletteProps) {
	const t = useMessages("commandPalette", commandPaletteMessages, labels);
	const compact = useCompactViewport();
	const [filter, setFilter] = useState<PaletteFilter>("all");
	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	const [actionTarget, setActionTarget] = useState<PaletteItem | null>(null);
	const highlightMovedRef = useRef(false);
	const markHighlightMoved = useCallback(() => {
		highlightMovedRef.current = true;
	}, []);

	useEffect(() => {
		if (!open) {
			setActionTarget(null);
			setHighlightedId(null);
			setFilter("all");
		}
	}, [open]);

	const visible = useMemo(() => filterPaletteItems(items, query, filter), [filter, items, query]);
	const grouped = useMemo(() => groupPaletteItems(visible), [visible]);
	const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);

	useEffect(() => {
		highlightMovedRef.current = false;
	}, [actionTarget, filter, open, query]);

	useEffect(() => {
		if (!open) return;
		const ids =
			actionTarget !== null
				? (actionTarget.actions ?? [])
						.filter((action) => action.disabled !== true)
						.map((action) => action.id)
				: grouped.flatMap((bucket) =>
						bucket.items.filter((item) => item.disabled !== true).map((item) => item.id),
					);
		setHighlightedId((prev) => resolvePaletteHighlight(ids, prev, highlightMovedRef.current));
	}, [actionTarget, grouped, open]);

	const handleKeyDown = useCallback(
		(event: KeyboardEvent<HTMLDivElement>) => {
			if (actionTarget !== null && event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setActionTarget(null);
				return;
			}
			if (
				actionTarget === null &&
				(event.ctrlKey || event.metaKey) &&
				event.key.toLowerCase() === "k"
			) {
				const target = highlightedId !== null ? itemById.get(highlightedId) : undefined;
				if (target?.actions && target.actions.length > 0) {
					event.preventDefault();
					event.stopPropagation();
					setActionTarget(target);
				}
			}
		},
		[actionTarget, highlightedId, itemById],
	);

	return (
		<UiDialog open={open} onOpenChange={(next) => onOpenChange(next)}>
			<UiDialogBackdrop className="fixed inset-0 z-50 bg-scrim transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0" />
			<UiDialogContent
				onKeyDown={handleKeyDown}
				className={cn(
					"fixed inset-x-0 top-28 z-50 mx-auto flex max-h-[calc(100dvh-9rem)] w-[calc(100%-3rem)] max-w-palette flex-col overflow-hidden rounded-2xl border border-border bg-card text-ink shadow-overlay outline-none",
					"max-md:inset-0 max-md:top-0 max-md:max-h-none max-md:w-full max-md:max-w-none max-md:rounded-none max-md:border-0",
					"transition-opacity duration-220 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
				)}
			>
				<UiDialogTitle className="sr-only">{t("title")}</UiDialogTitle>
				<Command
					query={actionTarget ? "" : query}
					onQueryChange={(next) => {
						if (!actionTarget) onQueryChange(next);
					}}
					value={highlightedId}
					onValueChange={(next) => {
						if (highlightMovedRef.current) setHighlightedId(next);
					}}
					onPointerMoveCapture={markHighlightMoved}
					onKeyDownCapture={(event) => {
						if (HIGHLIGHT_KEYS.has(event.key)) markHighlightMoved();
					}}
					filter={false}
					autoHighlight
					className="flex min-h-0 flex-1 flex-col"
				>
					<div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-5">
						{loading ? (
							<LoaderCircle
								aria-hidden="true"
								className="size-5 shrink-0 animate-spin text-muted-foreground"
							/>
						) : (
							<Search aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
						)}
						<CommandInput
							aria-label={t("placeholder")}
							placeholder={actionTarget ? actionTarget.title : t("placeholder")}
							className="h-full min-w-0 flex-1 bg-transparent text-lg text-ink placeholder:text-muted-foreground focus-visible:outline-none"
						/>
						{compact ? (
							<IconButton
								label={t("close")}
								icon={<X />}
								onClick={() => onOpenChange(false)}
								className="size-11"
							/>
						) : (
							<Kbd keys="Esc" className="touch:hidden" />
						)}
					</div>

					{actionTarget === null ? (
						<div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border px-5 py-2.5">
							{PALETTE_FILTERS.map((key) => (
								<Chip key={key} selected={filter === key} onSelectedChange={() => setFilter(key)}>
									{t(FILTER_LABEL_KEY[key])}
								</Chip>
							))}
						</div>
					) : (
						<div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-2 text-xs text-muted-foreground">
							<span>{actionTarget.title}</span>
							<button
								type="button"
								onClick={() => setActionTarget(null)}
								className="rounded-sm px-1.5 py-0.5 text-accent-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
							>
								{t("actionsBack")}
							</button>
						</div>
					)}

					<CommandStatus className="sr-only">
						{loading
							? t("loading")
							: t("resultCount", {
									count: actionTarget ? (actionTarget.actions?.length ?? 0) : visible.length,
								})}
					</CommandStatus>

					<CommandList className="min-h-0 flex-1 overflow-y-auto p-2">
						{actionTarget !== null ? (
							<CommandGroup>
								{(actionTarget.actions ?? []).map((action) => (
									<CommandItem
										key={action.id}
										value={action.id}
										label={action.label}
										{...(action.disabled ? { disabled: true } : {})}
										onSelect={() => {
											if (action.disabled) return;
											action.run();
											onOpenChange(false);
										}}
										className="group flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-base text-ink outline-none data-disabled:cursor-not-allowed data-disabled:opacity-45 data-highlighted:bg-accent-soft touch:min-h-11"
									>
										<span className="min-w-0 flex-1 truncate">{action.label}</span>
										<span className="shrink-0 touch:hidden">
											<Kbd keys="Enter" className="hidden group-data-highlighted:inline-flex" />
										</span>
									</CommandItem>
								))}
							</CommandGroup>
						) : (
							grouped.map(({ group, items: groupItems }) => (
								<CommandGroup key={group} className="mb-2 last:mb-0">
									<CommandGroupLabel className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
										{t(GROUP_LABEL_KEY[group])}
									</CommandGroupLabel>
									{groupItems.map((item) => (
										<CommandItem
											key={item.id}
											value={item.id}
											label={item.title}
											{...(item.disabled ? { disabled: true } : {})}
											onSelect={() => {
												if (item.disabled) return;
												item.run();
												if (item.keepOpen !== true) onOpenChange(false);
											}}
											className="group flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-base text-ink outline-none data-disabled:cursor-not-allowed data-disabled:opacity-45 data-highlighted:bg-accent-soft touch:min-h-11"
										>
											<CommandItemIcon className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4">
												{item.icon}
											</CommandItemIcon>
											<span className="min-w-0 truncate">{item.title}</span>
											{item.detail !== undefined ? (
												<span className="min-w-0 truncate text-xs text-muted-foreground">
													{item.detail}
												</span>
											) : null}
											<span className="ms-auto shrink-0 touch:hidden">
												<Kbd keys="Enter" className="hidden group-data-highlighted:inline-flex" />
											</span>
										</CommandItem>
									))}
								</CommandGroup>
							))
						)}
					</CommandList>

					{actionTarget === null && !loading && visible.length === 0 ? (
						<CommandEmpty className="px-5 py-8 text-center text-sm text-muted-foreground">
							{() => t("empty", { query })}
						</CommandEmpty>
					) : null}

					<footer className="flex h-10 shrink-0 items-center gap-4 border-t border-border px-4 text-xs text-muted-foreground touch:hidden">
						<span className="inline-flex items-center gap-1.5">
							<Kbd keys="↑ ↓" />
							<span>{t("hintSelect")}</span>
						</span>
						<span className="inline-flex items-center gap-1.5">
							<Kbd keys="Ctrl K" />
							<span>{t("hintActions")}</span>
						</span>
					</footer>
				</Command>
			</UiDialogContent>
		</UiDialog>
	);
}
