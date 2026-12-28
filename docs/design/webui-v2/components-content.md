# Components: status, structure and content

Rules in [components.md](components.md) apply.

## StatusBadge and StatusIcon

```ts
interface StatusBadgeProps { state: StatusKey; label?: ReactNode } // label defaults per ST-01…10
interface StatusIconProps {
	state: StatusKey;
	size?: 14 | 16 | 18 | 20; // 16
	label?: string; // accessible name; defaults to the state word
}
```

**C-STS-01** Badge: 22 high, pill, padding x 8, gap 4, `text-xs` 500, icon 12 (stroke 2.25), colours per the status table.
**C-STS-02** Icon alone (lists, rows): state colour, `role="img"` with a name. Omit the name only when the same word is visible beside it.
**C-STS-03** `run` rotates; reduced motion keeps the static icon. A status that changes live is announced politely by its container, not by each badge.
**C-STS-04** Replaces the SDK `StatusBadge`/`StatusDot`, task status tones, run card glyphs and page-local coloured text.

## Tag

```ts
interface TagProps { children: ReactNode; mono?: boolean }
```

**C-TAG-01** A static, non-status label ("人", "6 项改动", a capability). 20 high, radius 4, padding x 6, `text-xs muted-foreground`, `bg-sunk`. Not interactive (use Chip).

## PageHeader

```ts
interface PageHeaderProps {
	title: ReactNode;
	meta?: readonly ReactNode[]; // joined with "·"
	actions?: readonly PageHeaderAction[]; // in priority order
	extra?: ReactNode; // a control that is not an action: search, segments, Switch, saving mark
	back?: { label: string; onBack: () => void };
	headingLevel?: 1 | 2; // 1
	list?: boolean; // top-level compact list screen
}
interface PageHeaderAction {
	id: string;
	label: string;
	icon: ReactNode;
	onSelect?: () => void;
	render?: ReactElement; // a link
	primary?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	loading?: boolean;
	pressed?: boolean; // a toggle
	badge?: number;
	overflow?: boolean; // always in the overflow menu
}
```

**C-PH-01** At least 56 high, padding 8 × 24, bottom border, gap 16. Title `text-lg` 600, one line with ellipsis. Meta `text-xs muted-foreground`, separated by "·", may include a StatusIcon or Tag. Actions gap 8, after `extra`. Order: secondary actions, the primary, toggles, then the overflow `ellipsis` "更多操作" / "More actions". Secondary actions are labelled buttons (icon and label; `destructive` uses `danger`); at most one action is `primary`; an action with `pressed` set is an IconButton at every width. Secondary actions beyond three, and every `overflow` action, go to the Menu in array order, with `destructive` ones last after a separator.
**C-PH-02** Compact: 60 high, padding x 4, back IconButton 44. Every visible action is icon-only with `label` as its accessible name. At most two are visible beside the overflow menu, chosen as: the primary, then a `destructive` action that is not `overflow` (a stop must not hide), then array order; a `badge` or `loading` shows on the icon. The rest go to the Menu. The title keeps at least 8 characters: actions, then `extra`, move out of its way first (`extra` drops to a second row). A top-level list screen uses `text-xl` with no back button.
**C-PH-03** Replaces `EditorialPageHeader` and the web `SystemPage` header.

## Toolbar and SelectionBar

```ts
interface ToolbarProps { label: string; leading: ReactNode; trailing?: ReactNode }
interface SelectionBarProps {
	count: number; // 0 hides
	label: string; // toolbar name
	actions: readonly { id: string; label: string; icon: ReactNode; destructive?: boolean; run: () => void }[];
	onClear: () => void;
}
```

**C-TBR-01** Toolbar (filters under a header): padding 10 × 24, bottom border, wraps, gap 8; trailing meta `text-xs muted-foreground`. A 1 × 20 `border` rule separates filter groups.
**C-TBR-02** SelectionBar (board `Gallery`): floats centred; 48 high, padding 16 left, 8 right, radius 10, `bg-primary text-primary-foreground`, `shadow-floating`; "已选 {count} 个" / "{count} selected", divider, actions (32 high, icon + label), clear IconButton. Scrolls sideways if narrow. Every action, delete included, is `text-primary-foreground` (4.5:1 on the bar). The bar floats 20 above the bottom bars, so on a phone it sits above the tab bar (C-TST-02).
**C-TBR-03** Both use `@ui-sdk/react/toolbar` (one tab stop, arrow keys). `Esc` clears the selection.

## ListRow, SidebarHeader, section labels

```ts
interface ListRowProps {
	variant?: "item" | "nav" | "page"; // "item"
	leading?: ReactNode; // Avatar, icon tile or StatusIcon
	title: ReactNode;
	description?: ReactNode;
	meta?: ReactNode; // time or count
	status?: ReactNode; // StatusIcon or control at the end
	selected?: boolean;
	render?: ReactElement; // the link or button that covers the row
	actions?: ReactNode; // siblings of the covering element, never nested in it
}
interface SidebarHeaderProps { title: ReactNode; actions?: ReactNode; children?: ReactNode } // search, segments
```

| Variant | Use | Size |
| --- | --- | --- |
| `item` | sidebar lists | padding 8, gap 10, radius 8; leading 32; title `text-sm` 600, description and meta `text-xs muted-foreground` |
| `nav` | sidebar destinations | 36 high, padding x 10, radius 8, icon 16, `text-sm` `ink-soft`, count `text-xs` |
| `page` | lists in main | at least 60 high, padding x 24, gap 12, bottom border; title `text-base` 500; description `text-xs`; meta may be two lines right aligned |

**C-ROW-01** `selected`: `bg-accent-soft`, `aria-current`; `nav` also turns `accent-ink` 500. Hover `bg-hover`.
**C-ROW-02** The leading icon tile is 32 square, radius 8, `bg-sunk`, icon 16.
**C-ROW-03** Compact: at least 64 high (72 with a 40 avatar), padding x 16, `text-base` title, `text-sm` description, bottom border.
**C-ROW-04** `SidebarHeader`: padding 12 (8 below), gap 10; title row at least 32 high, `text-lg` 600, padding left 4, actions gap 4. `SectionLabel`: `text-xs` 500 `muted-foreground`, padding 14 12 4, optional count at the end. `SectionBand` (main lists): 40 high, padding x 24, `bg-sunk`, bottom border, same type.
**C-ROW-06** `meta` lines up with the title line, not with the middle of the row (board `Inbox`).
**C-ROW-05** Rows are a list (`ul`); arrow-key navigation is added only where the list is a `listbox` or tree through the primitive (chat tree uses `@ui-sdk/react/tree`).

## PreferenceRow

```ts
interface PreferenceRowProps {
	label: ReactNode;
	hint?: ReactNode;
	htmlFor?: string;
	modified?: { text: string; onReset?: () => void }; // "内置为 20", "沿用默认" override
	align?: "center" | "start";
	children?: ReactNode; // control
}
```

**C-PRF-01** Padding 12 × 16, gap 24, bottom border except last. Label `text-base` 500; hint `text-xs muted-foreground`, gap 2. Control at the end, gap 8. Below 34rem of its container the control goes under the label.
**C-PRF-02** `modified`: 6 px `accent-ink` dot and `text-xs accent-ink` text after the label. With `onReset` it is followed by a TextLink "改回默认" / "Reset to default".

## SettingsGroup

```ts
interface SettingsGroupProps {
	title?: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode; // rows
}
interface SettingsMoreRowProps { label: ReactNode; count: number; modifiedCount?: number; children: ReactNode }
```

**C-GRP-01** Title `text-base` 600, description `text-sm muted-foreground`, 8 above the body. Body: `bg-card`, `border`, radius 10, clipped; rows separated by their own bottom border. Never nested (PR-05).
**C-GRP-02** `SettingsMoreRow`: 48 high, padding x 16, `chevron-right` 14 (rotates when open), label `text-base` 500, "{count} 项" / "{count} items" at the end, "改过 {n} 项" / "{n} changed" marked as C-PRF-02. It is a Disclosure; it opens by itself when a search matches inside.

## Disclosure

```ts
// Disclosure, DisclosureTrigger, DisclosurePanel on @ui-sdk/react/collapsible
interface DisclosureProps { open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; children: ReactNode }
```

**C-DSC-01** Trigger is a button with `aria-expanded`, chevron leading; panel content is not indented more than 16.

## Table

```ts
interface TableProps<Row> {
	label: string;
	columns: readonly { id: string; header: ReactNode; width?: string; align?: "start" | "end"; cell: (row: Row) => ReactNode }[];
	rows: readonly Row[];
	rowKey: (row: Row) => string;
	selectedKey?: string;
	onRowActivate?: (row: Row) => void;
}
```

**C-TBL-01** For comparing columns; a single-column list uses ListRow. `bg-card`, `border`, radius 10. Head cells `text-xs` 500 `muted-foreground`, body `text-sm ink-soft`, padding 8 × 16, row borders, none after the last. The first cell is a row header, `ink` 500, with an optional `text-xs` second line. Selected row `bg-accent-soft`.
**C-TBL-02** Semantic `table` with `th scope`. An activatable row has a button or link in its row header; the row click only extends it. Narrow containers scroll inside the table box.

## RunLedger

The one shape for agent work (chat, workspace, goal, task, upgrade history, contact history).

```ts
interface LedgerStep {
	id: string;
	state: StatusKey;
	title: ReactNode;
	meta?: ReactNode; // duration or time
	detail?: ReactNode; // short text
	output?: ReactNode; // usually a CodeBlock
	outputKind?: "diff" | "failure" | "raw"; // "raw"
}
interface RunLedgerProps {
	steps: readonly LedgerStep[];
	density?: "brief" | "standard" | "detailed"; // "standard"
	collapsible?: { summary: ReactNode; elapsed?: ReactNode; defaultOpen?: boolean; onStop?: () => void };
	label: string;
}
```

**C-LDG-01** Each step: a 20-wide gutter with StatusIcon 16 and a 1 px `line2` connector (at least 8 long, none after the last), then title `text-sm` `ink`, meta `text-xs muted-foreground tabular-nums` at the end, and detail or output 8 below. Steps are 14 apart.
**C-LDG-02** Collapsed bar (board `Main`): 32 high (44 compact), radius 6 (8), padding x 10 (12), `text-sm`. Finished: `bg-sunk ink-soft`, state icon, "完成 {n} 步：…" / "{n} steps done: …", elapsed, `chevron-right` 14. Running: `bg-accent-soft accent-ink`, current step, live timer, TextLink "停止" / "Stop" (a sibling of the toggle, not inside it).
**C-LDG-03** Density: `brief` shows titles only; `standard` adds `detail` and any `output` of kind `diff` or `failure`; `detailed` also shows `raw` output. A failed step always shows its reason (`detail`), in every density. The caller sets `outputKind`; the step state does not choose it. The choice is per browser; SegmentedControl "简洁 / 标准 / 详细" (Brief / Standard / Detailed).
**C-LDG-04** Ordered list. New steps do not steal focus or re-announce the list; the current step is announced politely. It renders what the server recorded and invents no steps.
**C-LDG-05** Replaces `RunCard`, `run-steps` presentation and the unused agent activity components.

## Meter

```ts
interface MeterProps {
	label: string;
	value?: number; // 0…max; omit for unknown progress (no bar fill)
	max?: number; // 100
	tone?: "accent" | "warning";
	segments?: readonly { id: string; label: string; value: number; tone: 1 | 2 | 3 | 4 | 5 }[];
	size?: 4 | 6 | 8; // 6
}
```

**C-MTR-01** Pill track `bg-border`; fill `accent-ink` or `warning`. Segmented meters use `chart-1…5` with 1 px gaps and always come with a legend (8 px square radius 2, name, value `tabular-nums`).
**C-MTR-02** Progress of work uses `@ui-sdk/react/progress`; a level (context, budget, storage) uses `@ui-sdk/react/meter`. Both have a name and a text value; the number is also visible nearby.

## KeyValue

```ts
interface KeyValueProps { items: readonly { id: string; label: ReactNode; value: ReactNode; mono?: boolean }[] }
```

**C-KV-01** A `dl`. Each row: padding 6 block, gap 16, `text-sm`; label `muted-foreground`, value `ink` at the end, one line with ellipsis and full value on hover or focus. Blocks are separated by a top border and 8 of padding.

## EmptyState

```ts
interface EmptyStateProps { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode }
```

**C-EMP-01** Centred, padding 24, gap 12: icon 24 `muted-foreground`, title `text-base` 600, description `text-sm muted-foreground` at most 280 wide, then one action. No border or illustration. Copy per ERR-07.

## ErrorState

```ts
interface ErrorStateProps { title: ReactNode; description?: ReactNode; onRetry?: () => void; variant?: "row" | "block" }
```

**C-ERR-01** `row` (inside a list or group): padding 16, `circle-alert` 16 `destructive`, title `text-base` 500, description `text-sm muted-foreground`, `secondary` `sm` "重试" / "Retry". `block`: the same content centred like EmptyState. `role="alert"` once. The description is a plain sentence; raw error text goes behind "详情" / "Details".

## Banner

```ts
interface BannerProps { tone: "info" | "warning" | "danger"; title: ReactNode; children?: ReactNode; action?: ReactNode; variant?: "bar" | "block" }
```

**C-BNR-01** A condition that affects the whole page or panel. Fill `accent-soft`, `warning-soft` or `destructive-soft`, text `ink`, icon 16 in the tone colour. `bar`: 40 high, padding x 16, `text-sm` (connection lost). `block`: padding 16, radius 10, title `text-base` 600, body `text-sm ink-soft`, action at the end. `role="status"`; `alert` only for `danger`.

## Skeleton and Spinner

```ts
interface SkeletonProps { variant?: "rows" | "text" | "tiles" | "form"; count?: number; label?: string }
interface SpinnerProps { size?: 14 | 16; label: string; showLabel?: boolean }
```

**C-SKL-01** Blocks `bg-border` radius 4. A row: 32 square and two bars (12 and 10 high) of varied width, 20 apart. Container `aria-busy="true"`, name "正在加载" / "Loading". Shown after 150 ms to avoid flashes; opacity pulse only.
**C-SPN-01** Rotating `loader-circle` `muted-foreground` with a name (ERR-06).

## Kbd

```ts
interface KbdProps { keys: string } // "Ctrl K"; renders ⌘ on macOS
```

**C-KBD-01** `kbd`, 20 high, radius 4, padding x 6, `font-mono text-xs muted-foreground bg-sunk`. Hidden on touch.

## Avatar

```ts
interface AvatarProps {
	name: string;
	src?: string;
	size?: 24 | 28 | 32 | 36 | 40 | 48; // 32
	shape?: "circle" | "square"; // circle: people and groups; square: services
	assistant?: boolean; // the Tsukaima logo
}
```

**C-AVA-01** `bg-hover ink-soft`, first grapheme of the name, 600, `text-xs` up to 32, `text-base` above; square radius 8. A failed image falls back to the initial. Decorative when the name is adjacent, otherwise named. `assistant` uses the brand square.

## CodeBlock

```ts
interface CodeBlockProps { code: string; label?: string; copyable?: boolean; maxHeight?: number } // 288
```

**C-COD-01** `bg-sunk`, radius 6, padding 12, `font-mono text-xs ink-soft`, preserves whitespace, scrolls inside, focusable when it scrolls, copy IconButton at the top end.

## Resizable

**C-RSZ-01** A styled wrapper of `@ui-sdk/react/resizable` for percentage splits (the shell's pixel-width frames use their own handle with the same look, [P-SH-02](pages/shell.md#frames)): at rest it looks like the 1 px `border`, with a 5 px hit area; hover, focus and drag show `bg-line2`; keyboard per KB-09, widths per F-LAY-01. Not exported to plugins.
