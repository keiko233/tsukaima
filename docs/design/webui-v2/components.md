# Shared components

Contracts: [controls](components-controls.md), [overlays](components-overlays.md), [content](components-content.md). Board: `ComponentGallery`, `States`.

## Rules for every component

| Id | Rule |
| --- | --- |
| C-GEN-01 | Lives in `packages/ui/src/components/<kebab-name>.tsx`, one family per file, at most 450 lines. The `motion/`, `editorial/` folders end up empty; `agents/` keeps only chat-specific parts. Existing files are moved (`git mv`) and reshaped, not copied. |
| C-GEN-02 | Exported from `@tsukaima/ui` and `@tsukaima/ui/components/<name>`. `@tsukaima/sdk/ui` re-exports everything a plugin panel may use (C-GEN-10). |
| C-GEN-03 | Behaviour comes from the matching `@ui-sdk/react/<entry>` primitive. No hand-written `role`, focus trap, roving focus or dismissal. Compose with the primitive's `render` prop, never an `as` prop. |
| C-GEN-04 | Built-in strings use the existing `useMessages` mechanism: English default, `labels` prop override. `apps/web` supplies the translated set once through `LocaleProvider`. |
| C-GEN-05 | `className` is for placement only (margin, width, flex, grid). Callers do not restyle colour, type, height or radius. |
| C-GEN-06 | Props work under `exactOptionalPropertyTypes`. Native attributes of the root element are forwarded, with `ref`. |
| C-GEN-07 | Interactive states: default, hover (pointer only), focus-visible (F-FOC-01), disabled (`opacity-45` applied once, on one element; no events), and loading where listed. A press has no style of its own: with a pointer it shows the hover fill. `aria-pressed` and selected are states of their own (C-ICB-02). |
| C-GEN-08 | Touch targets follow F-LAY-06 without a prop. |
| C-GEN-09 | Each component has a behaviour test (keyboard, names, states). |
| C-GEN-10 | SDK exports: every component below except `CommandPalette`, `UnsavedChangesDialog`, `Resizable` and `Drawer`; plus the hooks `useUnsavedChanges` and `usePluginToast`. |

Types used below:

```ts
type ControlSize = "sm" | "md" | "lg"; // 28 | 32 | 40
type StatusKey =
	| "run" | "wait" | "ok" | "bad" | "pause"
	| "queue" | "plan" | "off" | "unknown" | "on";
```

## Where each component lives

| Component | File under `packages/ui/src/components/` | Starts from |
| --- | --- | --- |
| Button, IconButton, TextLink | `button.tsx`, `icon-button.tsx`, `text-link.tsx` | `motion/button/base.tsx` |
| Input, Textarea, NumberInput, Field | `input.tsx`, `textarea.tsx`, `number-input.tsx`, `field.tsx` | `motion/input.tsx`, web `number-field.tsx`, SDK `Field` |
| Select, Switch, Checkbox, RadioGroup | `select.tsx`, `switch.tsx`, `checkbox.tsx`, `radio-group.tsx` | `editorial/select.tsx`, `editorial/switch.tsx`, `motion/checkbox.tsx` |
| SegmentedControl, Tabs, Chip | `segmented-control.tsx`, `tabs.tsx`, `chip.tsx` | `editorial/segmented-control.tsx`, `editorial/tabs.tsx` |
| Dialog, ConfirmDialog, UnsavedChangesDialog, Drawer | `dialog.tsx`, `confirm-dialog.tsx`, `unsaved-changes.tsx`, `drawer.tsx` | `editorial/dialog.tsx`, web `modal.tsx` |
| Popover, Menu, Tooltip, Toast | `popover.tsx`, `menu.tsx`, `tooltip.tsx`, `toast.tsx` | `editorial/popover.tsx`, `motion/popover-morph.tsx`, `motion/animated-toast-stack.tsx` |
| SaveBar, CommandPalette | `save-bar.tsx`, `command-palette.tsx` | web `form-action-bar.tsx` |
| StatusBadge, StatusIcon, Tag | `status.tsx`, `tag.tsx` | SDK `StatusBadge`, `StatusDot` |
| PageHeader, Toolbar, SelectionBar | `page-header.tsx`, `toolbar.tsx` | `editorial/page-header.tsx` |
| ListRow, SectionLabel, SectionBand, SidebarHeader | `list-row.tsx`, `sidebar-header.tsx` | web shell `primitives.tsx` |
| PreferenceRow, SettingsGroup, Disclosure | `preference-row.tsx`, `settings-group.tsx`, `disclosure.tsx` | `editorial/preference-row.tsx`, `group.tsx`, `disclosure.tsx` |
| Table | `table.tsx` | new |
| RunLedger | `run-ledger.tsx` | web `run-card.tsx` |
| Meter, KeyValue | `meter.tsx`, `key-value.tsx` | SDK `ProgressBar`, `KeyValueList` |
| EmptyState, ErrorState, Banner, Skeleton, Spinner | `empty-state.tsx`, `error-state.tsx`, `banner.tsx`, `skeleton.tsx`, `spinner.tsx` | SDK `components.tsx`, web `InlineError` |
| Kbd, Avatar, CodeBlock, Resizable | `kbd.tsx`, `avatar.tsx`, `code-block.tsx`, `resizable.tsx` | web `Avatar`, SDK `CodeBlock`, `editorial/resizable.tsx` |

Tsukaima-specific pieces shown in the gallery but tied to one screen family (message, composer, approval card, media tile, context usage) are specified in the page files. They are built from the components here.

## Deleting

**C-MIG-01 Dead today.** Reachability from every import outside `packages/ui` (barrel imports resolved per symbol) finds these unused. Delete them in the first code layer, with their `messages.ts` and now-unused dependencies.

| Path under `packages/ui/src/` | Lines |
| --- | --- |
| `components/agents/agent-activity/` (all four files) | 660 |
| `components/agents/approval-card/` (all three files) | 552 |
| `components/agents/{agent-code,ai-sidebar,chat-app,citations,code-block,file-diff}.tsx` | 1999 |
| `components/agents/{image-generation,streaming-response,tool-approval,tool-result}.tsx` | 1210 |
| `components/agents/loading-states/{agent-progress.tsx,reasoning-text.tsx,index.ts}` | 360 |
| `components/motion/{animated-sidebar,radio,shared-layout-bg,text-scramble}.tsx` | 1566 |
| `lib/favicon.ts`, `lib/hooks/{use-favicon,use-on-open,use-row-cursor,use-touch-capable}.ts` | 182 |

**C-MIG-02 Dead once replaced.** Delete in the layer that removes the last importer.

| Path | Replaced by |
| --- | --- |
| `ui/components/motion/button/` (`base`, `index`, `magnetic`, `metallic`, `stateful`), `motion/magnetic.tsx` | Button, IconButton |
| `ui/components/motion/{card,loader}.tsx` | SettingsGroup, Spinner |
| `ui/components/motion/{input,checkbox,switch,tabs}.tsx` | new files |
| `ui/components/motion/{popover-morph.tsx,popover-position.ts}`, `lib/focusable.ts` | Menu, Popover |
| `ui/components/motion/animated-toast-stack.tsx` | Toast |
| `ui/components/motion/{action-swap,action-swap-roll}.tsx` | nothing (used only by dead parts and the todo list) |
| `ui/components/editorial/` (all, including `expandable-row`, `kpi-strip`) | files above; `ExpandableRow` → Disclosure, `KpiStrip` → KeyValue |
| `ui/components/agents/{todo-list,agent-disclosure}.tsx`, `loading-states/` rest | RunLedger and the page specs |
| `sdk/src/ui/field-select.tsx` | Select |
| `web/routes/_modules/ui/{modal,form-action-bar,number-field,field-select}.tsx` | Dialog, SaveBar, NumberInput, Select |
| `web/routes/_modules/shell/primitives.tsx` | Avatar, ListRow, EmptyState, ErrorState, Input |
| `web/routes/(system)/_modules/{page-header,settings-info-row}.tsx` | PageHeader, KeyValue |
| `web/routes/(messaging)/_modules/run-card.tsx` | RunLedger |

`message.tsx`, `message-bubble.tsx`, `message-scroller.tsx`, `message-context.tsx`, `prompt-input.tsx` and `motion/preview-rail.tsx` are in use; the Chats and Workspace page specs decide them.

## Migrating existing usages

**C-MIG-03** Each row is done by codemod or by hand in the layer that introduces the replacement, so every layer type-checks. No compatibility aliases remain at the top of the stack.

| Today | v2 |
| --- | --- |
| `Button` without `variant` (default was primary) | add `variant="primary"` first, then change the default to `secondary`; page work demotes extras |
| `variant="primary"` / `"secondary"` / `"ghost"` / `"danger"` | same name |
| `variant="outline"` | `secondary` |
| `variant="soft"` | `accent` |
| `variant="link"`, `ButtonLink` | `TextLink`, or `Button render={<Link />}` |
| `size="xs"` | `sm` |
| `size="icon" / "iconSm" / "iconLg"` | `IconButton size="md" / "sm" / "lg"` |
| `pressScale`, `ripple`, `MagneticButton`, `MetallicButton`, `StatefulButton` | removed; `loading` covers progress |
| `EditorialDialog*` | `Dialog*` |
| `EditorialPopover*` | `Popover*`, or `Menu*` for action lists |
| `EditorialSelect*`, `FieldSelect` | `Select*` |
| `EditorialSwitch`, motion `Switch` | `Switch` |
| `EditorialTabs*`, motion `Tabs*` | `Tabs*` |
| `EditorialGroup`, `PluginSection`, `Card*` | `SettingsGroup` |
| `EditorialPageHeader` | `PageHeader` |
| `StatGrid`, `Stat`, `KpiStrip`, `KeyValueList` | `KeyValue` |
| SDK `StatusBadge` (plugin snapshot), `StatusDot` | `StatusBadge state={…}` through the ST-12 mapping |
| `ProgressBar` | `Meter` |
| `Alert` | `Banner` (page-level notice) or `ErrorState` (failed load) |
| `Loader` | `Spinner` |
| `PluginPage`, `PluginToolbar` | keep the names; re-implement with `PageHeader` rules and `Toolbar` |
| `PluginConfigForm` | keeps its API; renders Field controls and a SaveBar |
| `useAnimatedToastStack` in `lib/toast.tsx` | `Toast` queue; `useToast` keeps `success/error/info/loading/dismiss/update` |
