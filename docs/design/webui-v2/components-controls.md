# Components: actions and form controls

Rules in [components.md](components.md) apply. Heights: `sm` 28, `md` 32, `lg` 40, touch 36 (fields 40), each with a 44 hit area. Controls side by side on touch sit at least 8 apart so hit areas never overlap.

## Button

**C-BTN-01** A button makes one thing happen. A region (header, footer, dialog, card) has at most one `primary`.

```ts
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	variant?: "primary" | "secondary" | "ghost" | "accent" | "danger"; // "secondary"
	size?: ControlSize; // "md"
	filled?: boolean; // danger only; the confirm button of ConfirmDialog
	loading?: boolean;
	leadingIcon?: ReactNode;
	trailingIcon?: ReactNode;
	fullWidth?: boolean;
	render?: ReactElement; // link composition: render={<Link to="/inbox" />}
}
```

**C-BTN-02** Anatomy: `[leading icon] label [trailing icon]`, `inline-flex`, gap 6, radius 6, `text-sm` 500, 1 px border, `type="button"` by default.

| Size | Height | Padding x | Type | Icon |
| --- | --- | --- | --- | --- |
| `sm` | 28 | 10 | `text-sm` | 16 |
| `md` | 32 | 12 | `text-sm` | 16 |
| `lg` | 40 | 16 | `text-base` | 18 |

| Variant | Fill | Text | Border | Hover |
| --- | --- | --- | --- | --- |
| `primary` | `primary` | `primary-foreground` | `primary` | `brightness-94` |
| `secondary` | `card` | `ink` | `line2` | `brightness-94` |
| `ghost` | none | `ink-soft` | transparent | `bg-hover` |
| `accent` | `accent-soft` | `accent-ink` | `accent-soft` | `brightness-94` |
| `danger` | `card` | `destructive` | `line2` | `brightness-94` |
| `danger` + `filled` | `destructive-soft` | `destructive` | `destructive-soft` | `brightness-94` |

| State | Behaviour |
| --- | --- |
| focus-visible | ring per F-FOC-01 |
| loading | spinning `loader-circle`, `aria-busy="true"`, clicks ignored, stays focusable. It replaces the leading icon; without one it sits over the label, which keeps its space and its accessible name. The width never changes |
| disabled | `opacity-45`; if the reason is not obvious, a Tooltip or adjacent text states it |

**C-BTN-03** `Enter` and `Space` activate. A link rendered as a button keeps link semantics.
**C-BTN-04** Replaces the seven-variant, seven-size motion button and its four wrappers (C-MIG-02).

## IconButton

**C-ICB-01** An icon-only action whose meaning is established (close, more, edit, delete, send).

```ts
interface IconButtonProps extends Omit<ButtonProps, "children" | "leadingIcon" | "trailingIcon" | "filled" | "fullWidth" | "variant"> {
	label: string; // accessible name and tooltip
	icon: ReactNode;
	pressed?: boolean; // toggle; renders aria-pressed
}
```

| Size | Box | Icon |
| --- | --- | --- |
| `sm` | 28 × 28 | 16 |
| `md` | 32 × 32 | 16 |
| `lg` | 40 × 40 | 20 |

**C-ICB-02** Radius 6, no border, `text-muted-foreground`, hover `bg-hover`. `pressed`: `bg-accent-soft text-accent-ink`.
**C-ICB-03** `label` sets `aria-label`; a Tooltip shows it (never the `title` attribute). A disabled IconButton uses `aria-disabled` rather than `disabled`, so it stays focusable and its tooltip stays reachable. For toggles the label stays the same in both states.

## TextLink

**C-LNK-01** A quiet inline action or navigation inside text and row meta ("查看判断", "复制", "全部记住").

```ts
interface TextLinkProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	leadingIcon?: ReactNode; // 12
	render?: ReactElement;
}
```

**C-LNK-02** Height 24, padding x 4, radius 4, `text-xs` 500, `text-accent-ink`, hover underline (offset 3). Renders a `button`, or a link through `render`. Links inside message text are plain underlined anchors.

## Field

**C-FLD-01** Label, control, then hint or error. Gap 6.

```ts
interface FieldProps {
	label: ReactNode;
	hint?: ReactNode;
	error?: ReactNode; // replaces hint
	required?: boolean;
	children: ReactElement; // one control
}
```

**C-FLD-02** Built on `@ui-sdk/react/field`: label `text-sm` 500 `ink`; hint `text-xs muted-foreground`; error `text-sm destructive` with `circle-alert` 14. The control gets `aria-describedby` and `aria-invalid`. Required fields show "（必填）" / "(required)" in the label, not an asterisk alone. A control without a visible label requires `aria-label`.

## Input

```ts
interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "size"> {
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	size?: ControlSize; // "md"
	invalid?: boolean;
	leadingIcon?: ReactNode;
	suffix?: ReactNode; // unit or short action
	mono?: boolean; // keys, URLs, paths
}
```

**C-INP-01** Anatomy: a bordered box (`bg-card`, `border-input`, radius 6, padding x 10, gap 8) holding icon 16 `muted-foreground`, the input (`text-sm`; `text-base` at `lg`; 16 px on touch), and suffix `text-xs muted-foreground`.
**C-INP-02** Types: `text`, `password`, `search`, `url`, `email`, `date`, `time`, `datetime-local`. A search input has a `search` leading icon; `Esc` clears it before closing anything.
**C-INP-03** States: focus draws the ring on the box; invalid uses `border-destructive`; disabled `opacity-45`; read-only `bg-sunk`. No shake or success animation. Placeholder is `muted-foreground` and never replaces a label.
**C-INP-04** Secrets: the stored value is shown masked with "更换" / "Replace"; the full secret is never sent back to the browser.
**C-INP-05** `onValueChange` replaces today's `onChange(value)`; `label`, `error` and `success` props move to Field or disappear.

## Textarea

```ts
interface TextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "defaultValue" | "onChange"> {
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	invalid?: boolean;
	autoGrow?: { maxRows: number };
	mono?: boolean;
}
```

**C-TXA-01** `bg-card`, `border-input`, radius 6, padding 12, `text-base`, vertical resize, default 3 rows. A long prompt editor uses `rows={11}`, padding 16, line height 24. With `autoGrow` the manual resize handle is off. States as Input.

## NumberInput

```ts
interface NumberInputProps {
	value: number; // NaN while empty
	onValueChange: (value: number) => void;
	unit: string; // "秒", "次", "MB"
	min?: number;
	max?: number;
	step?: number; // 1
	invalid?: boolean;
	size?: ControlSize;
	disabled?: boolean;
	id?: string;
	"aria-label"?: string;
	"aria-describedby"?: string;
}
```

**C-NUM-01** Input box 112 wide with the unit as suffix, `tabular-nums`, `inputMode="decimal"`, no stepper buttons. `↑` `↓` step by `step`.
**C-NUM-02** The typed text is kept while editing. Empty emits `NaN`; an empty or out-of-range value marks the field invalid with the allowed range and blocks save. Values are never silently clamped or turned into 0.
**C-NUM-03** Pages show human units and convert from stored milliseconds themselves.

## Select

```ts
// compound, on @ui-sdk/react/select
interface SelectProps<V extends string> {
	value?: V | null;
	defaultValue?: V | null;
	onValueChange?: (value: V) => void;
	disabled?: boolean;
	children: ReactNode; // SelectTrigger + SelectContent
}
interface SelectTriggerProps { size?: ControlSize; invalid?: boolean; placeholder?: string; variant?: "field" | "chip"; "aria-label"?: string }
interface SelectItemProps { value: string; label?: string; description?: ReactNode; disabled?: boolean }
```

**C-SEL-01** `field` trigger: as Input box, `text-sm`, value left, `chevron-down` 14 right. Placeholder in `muted-foreground`. `chip` trigger: Chip shape with `chevron-down` 12, label "名称：值" / "Name: value".
**C-SEL-02** Popup: `bg-card`, `border`, radius 10, padding 4, `shadow-floating`, at least trigger width, scrolls within the viewport. Item 32 (44 touch), radius 6, padding x 8, `text-sm`; highlighted `bg-hover`; selected shows `check` 14 `accent-ink`. Long labels wrap.
**C-SEL-03** Keyboard: `Enter`/`Space`/`↓` open, arrows, `Home`/`End`, type-ahead, `Enter` chooses, `Esc` closes. Name from Field or `aria-label`.
**C-SEL-04** Above 12 options use the combobox variant (`SelectSearch` part, same popup) so models and sessions can be filtered.

## Switch

```ts
interface SwitchProps {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
	loading?: boolean;
	label?: string; // visible
	"aria-label"?: string; // required without label
}
```

**C-SWT-01** Track 36 × 20, padding 2, pill; thumb 16 `background`. Off `bg-input`, on `bg-accent-ink`. Thumb slides 120 ms.
**C-SWT-02** Applies at once (SAVE-02). `loading` shows the new position, disables input, and reverts on failure. `Space`/`Enter` toggle; `role="switch"` from `@ui-sdk/react/switch`.

## Checkbox

```ts
interface CheckboxProps {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	indeterminate?: boolean;
	disabled?: boolean;
	label?: string;
	description?: string;
	id?: string;
	"aria-label"?: string;
	"aria-describedby"?: string;
}
```

**C-CHK-01** For choosing several items or agreeing to a form value; a Switch is for turning behaviour on. Box 16, radius 4, `border-input` on `bg-card`; checked or mixed `bg-accent-ink` with `background` mark 12. Label `text-base`, description `text-xs muted-foreground`, gap 8. `Space` toggles; mixed is announced.

## RadioGroup

```ts
interface RadioGroupProps<V extends string> {
	value: V;
	onValueChange: (value: V) => void;
	options: readonly { value: V; label: ReactNode; description?: ReactNode; disabled?: boolean }[];
	"aria-label"?: string;
}
```

**C-RAD-01** For 2 to 5 exclusive choices that each need a description. Circle 16, `border-input`; selected: 5 px `accent-ink` ring. Rows gap 8, at least 32 high, whole row clickable. Arrows move and select.

## SegmentedControl

```ts
interface SegmentedControlProps<V extends string> {
	value: V;
	onValueChange: (value: V) => void;
	options: readonly { value: V; label: ReactNode; disabled?: boolean }[];
	size?: "sm" | "md"; // "md"
	fullWidth?: boolean;
	disabled?: boolean;
	"aria-label"?: string;
}
```

**C-SEG-01** For 2 to 6 short exclusive choices shown at once. Track `bg-sunk`, radius 8, padding 2, gap 2. Segment radius 6, `text-sm` 500, padding x 12; selected `bg-card text-ink shadow-raised`, others `muted-foreground`.

| Size | Track | Segment |
| --- | --- | --- |
| `sm` | 28 | 24, `text-xs`, padding x 10 |
| `md` | 32 | 28 |
| touch | 36 | 32 |

On touch the segment is drawn 32 high and its hit area is 44 (F-LAY-06), without overlapping its neighbours.

**C-SEG-02** Radio group semantics (`@ui-sdk/react/segmented-control`). It never wraps: if labels do not fit, use Select.

## Tabs

```ts
// compound: Tabs, TabsList, TabsTrigger, TabsContent on @ui-sdk/react/tabs
interface TabsProps<V extends string> { value?: V; defaultValue?: V; onValueChange?: (value: V) => void; children: ReactNode }
interface TabsTriggerProps { value: string; count?: number; disabled?: boolean; children: ReactNode }
```

**C-TAB-01** Tabs switch views of one object. List: bottom `border`, gap 20, no wrap (scrolls sideways if needed). Trigger 40 high, `text-sm` 500; selected `ink` with a 2 px inset `accent-ink` underline; others `muted-foreground`. A count follows the label ("改动 3").
**C-TAB-02** Arrows move and activate, `Home`/`End`. Panels stay mounted so drafts and scroll survive. A tab that is a page view is kept in the URL.

## Chip

```ts
interface ChipProps {
	selected?: boolean; // toggle filter
	onSelectedChange?: (selected: boolean) => void;
	count?: number;
	icon?: ReactNode;
	onRemove?: () => void; // tag editing
	removeLabel?: string;
	disabled?: boolean;
	children: ReactNode;
}
```

**C-CHP-01** 28 high (36 touch with a 44 hit area, padding x 12), pill, padding x 10, gap 6, `text-sm`. Default `bg-card text-ink-soft border-line2`; selected `bg-accent-soft text-accent-ink border-accent-line` 500. Count `text-xs muted-foreground tabular-nums`; icon 14.
**C-CHP-02** A filter chip is a button with `aria-pressed`. A removable chip has its own remove button with `x` 12 and a name ("移除「催促」" / "Remove “urge”"); `Backspace`/`Delete` on the focused chip removes it and moves focus to the next chip, else the previous one, else the group. The remove button's hit area is 44 on touch. A group of chips is a labelled `role="group"` (from `@ui-sdk/react/toolbar` when arrow navigation is wanted).
