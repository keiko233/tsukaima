# Components: overlays, feedback and saving

Rules in [components.md](components.md) apply. Every overlay: traps or manages focus through its `@ui-sdk/react` primitive, closes the top layer on `Esc`, returns focus to the opener, and follows F-ELV-03.

## Dialog

**C-DLG-01** A short task that must finish or be dismissed before continuing (create, edit a few fields). Long editing gets a page.

```ts
interface DialogProps { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }
interface DialogContentProps {
	title: ReactNode;
	description?: ReactNode;
	size?: "md" | "lg"; // 520 | 600
	footer?: ReactNode; // buttons, right aligned, gap 8
	dismissible?: boolean; // false while submitting
	children: ReactNode;
}
```

**C-DLG-02** Anatomy (board `ScheduleNew`): scrim `bg-scrim`; panel `bg-card`, `border`, radius 12, `shadow-overlay`, width `min(size, 100% − 48)`, height at most viewport − 48. Header: padding 12 block, 20 left, 12 right, bottom border; title `text-lg` 600; IconButton "关闭" / "Close" at `md` (32, 44 touch). Body: padding 20, gap 16, scrolls. Footer: padding 12 × 20, top border; order cancel (`ghost`), secondary, primary.
**C-DLG-03** `@ui-sdk/react/dialog`: modal, named by title, described by description. First focus goes to the first field. A dirty form in a dialog uses UnsavedChangesDialog before closing.
**C-DLG-04** Below 768 px it renders as a bottom Drawer with the same parts.
**C-DLG-05** Replaces `EditorialDialog*` and the web `Modal`.

## ConfirmDialog

**C-CFM-01** For CONF-01 actions only.

```ts
interface ConfirmDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode; // 删除「装备清单」这个会话？
	description: ReactNode; // counts, what is unaffected
	confirmLabel: string; // 删除会话
	confirmIcon?: ReactNode;
	tone?: "danger" | "primary"; // "danger"
	alternative?: { label: string; icon?: ReactNode; onSelect: () => Promise<void> | void };
	onConfirm: () => Promise<void> | void;
}
```

**C-CFM-02** Width 420, padding 20, gap 16, radius 12, no header bar or close button. Title `text-lg` 600, description `text-base muted-foreground`, gap 4. Buttons left aligned, gap 8: confirm (`danger filled`, or `primary`), alternative (`secondary`), "取消" / "Cancel" (`ghost`).
**C-CFM-03** `@ui-sdk/react/alert-dialog`. Initial focus on Cancel; outside click does not close; `Esc` cancels. While the returned promise runs, confirm shows `loading` and nothing dismisses; on rejection the dialog stays with the error under the description.

## UnsavedChangesGuard

**C-UCG-01** One registry of dirty drafts, one dialog.

```ts
// @tsukaima/ui (router-independent), re-exported by the SDK
function useUnsavedChanges(entry: {
	dirty: boolean;
	name: string; // 节奏
	count: number;
	save: () => Promise<boolean>; // false: stay
	discard: () => void;
}): void;
function UnsavedChangesProvider(props: { children: ReactNode }): ReactNode;
function useUnsavedGuard(): { run(leave: () => void): void }; // for tabs, panels, dialogs
```

`apps/web` owns `routes/_modules/shell/unsaved-changes-blocker.tsx`, which connects the registry to the router blocker and `beforeunload`.

**C-UCG-02** Dialog: ConfirmDialog layout.

| Part | zh-CN | en |
| --- | --- | --- |
| title | 保存对「{name}」的改动吗？ | Save changes to “{name}”? |
| body | 改了 {count} 项。不保存就离开，会恢复成原来的值。 | {count} changed. Leaving without saving restores the previous values. |
| `primary` | 保存并离开 | Save and leave |
| `secondary` | 不保存 | Don't save |
| `ghost` | 留在这里 | Stay here |

**C-UCG-03** Initial focus and `Esc` are "stay". If save fails, stay and show the error. Changing only the search params that do not unmount the draft is not leaving. Browser close uses the native `beforeunload` prompt.

## Drawer and Sheet

```ts
interface DrawerProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	side: "right" | "left" | "bottom";
	title: ReactNode;
	actions?: ReactNode;
	footer?: ReactNode;
	modal?: boolean; // true
	children: ReactNode;
}
```

**C-DRW-01** Used for the right panel below `wide`, and for sheets on compact screens. Right: width 344, `bg-sidebar`, left border. Bottom: full width, up to 90% height, radius 12 on top, drag to dismiss, safe-area padding. Header 56 high, title `text-base` 600, close IconButton. `shadow-overlay`, scrim when modal.
**C-DRW-02** `@ui-sdk/react/drawer`, 220 ms `ease-drawer`. The docked wide panel is not a Drawer: it is an `aside` with the same header and a `panel-right-close` button.

## Popover

```ts
interface PopoverContentProps { side?: "top" | "right" | "bottom" | "left"; align?: "start" | "center" | "end"; children: ReactNode }
// Popover, PopoverTrigger, PopoverContent, PopoverClose
```

**C-POP-01** Non-modal extra content with controls. `bg-card`, `border`, radius 10, padding 12, `shadow-floating`, offset 6, at most viewport − 32. Closes on outside press and `Esc`. An action list uses Menu instead.

## Menu

```ts
// Menu, MenuTrigger, MenuContent, MenuGroup, MenuSeparator, on @ui-sdk/react/menu
interface MenuItemProps {
	icon?: ReactNode;
	destructive?: boolean;
	shortcut?: string;
	disabled?: boolean;
	onSelect?: () => void;
	render?: ReactElement; // link item
	children: ReactNode;
}
```

**C-MNU-01** Popup as C-POP-01 with padding 4, min width 180. Item 32 (44 touch), radius 6, padding x 8, gap 8, `text-sm`, icon 16 `muted-foreground`, shortcut as Kbd at the end; highlighted `bg-hover`; destructive text and icon `destructive`, after a separator, last.
**C-MNU-02** `Enter`/`Space`/`↓` open; arrows, `Home`/`End`, type-ahead, `Esc`. The overflow trigger is `IconButton` `ellipsis` labelled "更多操作" / "More actions". On compact screens the menu opens as a bottom sheet.
**C-MNU-03** Replaces `MorphPopover` action lists and the rail's More menu.

## Tooltip

```ts
interface TooltipProps { content: ReactNode; side?: "top" | "right" | "bottom" | "left"; children: ReactElement }
```

**C-TIP-01** Names an icon-only control or explains a disabled one. `bg-primary text-primary-foreground`, `text-xs`, radius 6, padding 4 × 8, `shadow-floating`, 500 ms delay, max width 240. Shows on hover and keyboard focus, closes on `Esc`; never on touch and never the only source of needed information. `@ui-sdk/react/tooltip`.

## Toast

```ts
interface ToastOptions {
	title: ReactNode;
	description?: ReactNode;
	status?: "success" | "error" | "info" | "loading";
	action?: { label: string; onSelect: () => void | Promise<void> };
	undo?: () => void | Promise<void>; // shows 撤销 / Undo
	duration?: number;
}
// useToast(): { show, success, error, info, loading, update, dismiss }
```

**C-TST-01** Anatomy (board `States`): `bg-primary text-primary-foreground`, at least 48 high, padding 16 left, 8 right, radius 10, `shadow-floating`, title `text-base`; description `text-sm`; action is a 32-high borderless button, `text-sm` 600 underlined. Status icon 16 for error and loading.
**C-TST-02** Bottom centre, newest on top, at most 3, above every bottom bar. Each bar (the mobile tab bar, a visible SaveBar) publishes its height as a CSS variable on the root element and removes it on unmount; several bars add up. Toasts and the SelectionBar (C-TBR-02) sit above that sum. No component hard-codes a bar height or offset.
**C-TST-03** Lifetime: undo 8 s; success and info 4 s; error until dismissed (with a close button); loading until updated. Hover or focus pauses.
**C-TST-04** `@ui-sdk/react/toast`: errors announce assertively, others politely. A toast is never the only record of a failure that needs action.
**C-TST-05** Plugins: `usePluginToast` keeps `success/error/info(message, description?)` and gains `undo(message, onUndo)`.
**C-TST-06** Messages that only confirm what the screen already shows are not toasted (an immediate setting uses the "已保存" indicator, SAVE-04).

## SaveBar

```ts
interface SaveBarProps {
	dirtyCount: number; // 0 hides the bar
	message?: ReactNode; // default "{count} 项未保存" / "{count} unsaved"
	saveLabel?: string; // "保存" / "Save"; e.g. 保存并应用
	saving?: boolean;
	invalid?: boolean;
	onSave: () => void;
	onDiscard: () => void;
}
```

**C-SAV-01** Sticks to the bottom of the surface it saves (page, panel, inspector, dialog excluded). Padding 12 × 16, top border, `bg-card`. Left: 6 px `accent-ink` dot and `text-sm` message. Right: "放弃" / "Discard" (`ghost`), save (`primary`).
**C-SAV-02** Hidden when clean; appearing must not move the focused field out of view. Message is `aria-live="polite"`. `Ctrl S` saves the visible bar. Saving: save shows `loading` and stays focusable (not `disabled`), discard disabled. Invalid: save disabled, and the bar says how many fields need attention even when `message` is set. The bar publishes its height (C-TST-02).
**C-SAV-03** Registers with `useUnsavedChanges` where the page passes a name. Replaces `FormActionBar` and per-form save buttons, including `PluginConfigForm`'s.

## CommandPalette

```ts
interface PaletteItem {
	id: string;
	group: "chats" | "tasks" | "settings" | "library" | "contacts" | "commands";
	icon: ReactNode;
	title: string;
	detail?: string;
	actions?: readonly { id: string; label: string; run: () => void }[];
	matched?: boolean; // the provider already matched the query: never filtered out again
	keepOpen?: boolean; // choosing it does not close the palette (retry rows)
	run: () => void;
}
interface CommandPaletteProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	query: string;
	onQueryChange: (query: string) => void;
	items: readonly PaletteItem[];
	loading?: boolean;
}
```

The shell is in `@tsukaima/ui`; data providers live in `apps/web/src/routes/_modules/palette/`.

**C-PAL-01** (board `Palette`) Width 640, top 112, radius 12, `shadow-overlay`. Input row 56 high, padding x 20, `search` 20, `text-lg`, `Esc` Kbd. Filter chips 全部, 对话, 任务, 设置, 命令 (All, Chats, Tasks, Settings, Commands). Group labels `text-xs muted-foreground`: 对话, 任务与目标, 设置, 资料库, 联系人, 命令 (Chats, Tasks and goals, Settings, Library, Contacts, Commands). Groups without a chip (资料库, 联系人) show only under 全部. Item 40 high (44 touch), radius 8, padding x 12, icon 16, title `text-base`, detail `text-xs muted-foreground`; highlighted `bg-accent-soft` with `Enter` Kbd. Footer 40 high, top border: "↑ ↓ 选择 / Select", "Ctrl K 对选中项的操作 / Actions for selection". On touch there are no keyboard hints: no `Esc`, no `Enter` and no footer.
**C-PAL-02** Built on `@ui-sdk/react/command` inside a dialog: combobox and listbox semantics, result count announced, empty state "没有匹配「{query}」的结果" / "No results for “{query}”". The first item is highlighted on open and again after each change of query or filter, and `Enter` runs it. Rows that arrive later, from a slower group, do not leave the highlight further down: it stays on the first item until the operator moves it. `Esc` works in steps: from an item's actions back to the results; then, with a query, clear it; then close (C-INP-02). Without `matched`, an item is shown when its title or detail contains the query.
**C-PAL-03** Commands call the same services as the visible controls, obey the same confirm and undo rules, and are listed only when the action is currently available. On compact screens the palette is full screen, with an IconButton "关闭" / "Close" (44) at the end of the input row.
