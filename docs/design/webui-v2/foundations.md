# Foundations

Implemented once in `apps/web/src/app.css`. Board: `Foundations`.

## Colour tokens

**F-COL-01** Components use only the utilities below (any prefix: `bg-`, `text-`, `border-`, `fill-`, `stroke-`, `ring-`, `outline-`). **F-COL-02** Raw values are defined in `:root` (light) and `.dark`; `@theme inline` maps `--color-<utility>` to them. The intermediate alias block (`--background: var(--paper)` …) is deleted.

| Design token | CSS variable | Utility colour | Existing variable | Light | Dark | Use |
| --- | --- | --- | --- | --- | --- | --- |
| paper | `--paper` | `background` | `--paper` (kept) | `#FDFDFC` | `#1C1E21` | content |
| side | `--side` | `sidebar` | `--side` (kept) | `#F5F5F3` | `#17191B` | sidebars, panels, tab bar, log dock |
| rail | `--rail` | `rail` | `--rail` (kept) | `#ECECE9` | `#111315` | rail |
| card | `--card` | `card` | `--card` (kept) | `#FFFFFF` | `#24272B` | containers, inputs, overlays |
| sunk | `--sunk` | `sunk` | new | `#F1F1EE` | `#141618` | code, wells, section bands, tags |
| hover | `--hover` | `hover` | new | `#EAEAE7` | `#2A2E32` | hover fill, avatar fill |
| ink | `--ink` | `ink` | `--ink` (kept) | `#23262A` | `#ECEBE6` | text |
| soft | `--ink-soft` | `ink-soft` | `--ink-soft` (kept) | `#3F4348` | `#D3D4D1` | secondary text |
| mut | `--muted-ink` | `muted-foreground` | `--muted-ink` (kept) | `#5C6065` | `#A6AAAD` | hints, times, meta |
| line | `--line` | `border` | `--line` (kept) | `#E3E3DF` | `#2E3236` | dividers, container borders, meter track |
| line2 | `--line2` | `line2` | `--line2` (kept) | `#D0D1CE` | `#41464B` | secondary button and chip borders, ledger connector |
| field | `--field` | `input` | new (was `--line2`) | `#8E9296` | `#747A80` | input borders, switch off |
| acc | `--accent-ink` | `accent-ink`, `ring` | `--accent-ink` (kept, new value) | `#3B607C` | `#A3C0D4` | selected, running, links, focus |
| accbg | `--accent-soft` | `accent-soft` | was a `color-mix` | `#E4ECF2` | `#283744` | selected row, running bar |
| accline | `--accent-line` | `accent-line` | new | `#B5C8D6` | `#41586A` | selected chip border |
| ok | `--ok` | `success` | `--sage` renamed | `#2F6B47` | `#8FC6A3` | done, connected |
| okbg | `--ok-soft` | `success-soft` | new | `#E4F0E9` | `#20342A` | |
| warn | `--warn` | `warning` | `--amber` renamed | `#805407` | `#E0B66E` | needs you, uncertain |
| warnbg | `--warn-soft` | `warning-soft` | new | `#F8EDD8` | `#3A301F` | |
| bad | `--bad` | `destructive` | `--terra` renamed | `#A3382E` | `#EF9A90` | failed, irreversible |
| badbg | `--bad-soft` | `destructive-soft` | new | `#F9E7E4` | `#412825` | |
| pri | `--primary-fill` | `primary` | new (was `--ink`) | `#23262A` | `#ECEBE6` | primary button, toast, tooltip |
| prifg | `--primary-ink` | `primary-foreground` | `--accent-fg` replaced | `#F7F5F1` | `#1C1E21` | text on `primary` |
| scrim | `--scrim` | `scrim` | new | `rgb(28 30 33 / 0.38)` | `rgb(0 0 0 / 0.55)` | behind dialogs, drawers |
| shadow | `--shadow-color` | via `shadow-*` | replaces `--glass-shadow` | `rgb(28 30 33 / 0.16)` | `rgb(0 0 0 / 0.5)` | elevation |
| c1 | `--chart-1` | `chart-1` | `--chart-messages` | `#3B607C` | `#A3C0D4` | series 1 |
| c2 | `--chart-2` | `chart-2` | `--chart-tools` | `#7E9DB3` | `#66879E` | series 2 |
| c3 | `--chart-3` | `chart-3` | `--chart-persona`, `--chart-policy` | `#A8754B` | `#D29A72` | series 3 |
| c4 | `--chart-4` | `chart-4` | `--chart-memories` | `#6E8F78` | `#8DB49A` | series 4 |
| c5 | `--chart-5` | `chart-5` | `--chart-turn`, `--chart-other`, `--chart-buffer`, `--chart-deferred` | `#B9BCBD` | `#565B60` | everything else; free space is `border` |

**F-COL-03** Dropped, with no replacement value: `--faint` (use `muted-foreground`), `--destructive-foreground` (destructive is never a solid red fill), `--glass-bg`, `--glass-border`, `--glass-strong-bg`, `--glass-thin-bg` and the `.glass*` classes, `--log-bg`, `--neon`, `--violet`, `--danger`, `--chart-free`.

**F-COL-04** Renamed utilities (codemod in the token layer; old names then fail drift checks):

| Old | New |
| --- | --- |
| `foreground`, `card-foreground`, `popover-foreground`, `secondary-foreground` | `ink` |
| `paper` | `background` |
| `popover`, `secondary` | `card` |
| `muted` under `hover:` / other | `hover` / `sunk` |
| `line` | `border` |
| `border-strong` | `line2` |
| `faint` | `muted-foreground` |
| `accent` | `accent-soft` |
| `violet` | `accent-ink` |
| `sage`, `neon` | `success` |
| `amber` | `warning` |
| `terra`, `danger` | `destructive` |
| `log` | `sidebar` |

**F-COL-05** No opacity modifiers on token colours (`bg-line2/60`, `text-muted-foreground/60`); use the token that exists. Disabled state uses element opacity.

**F-COL-06** Text meets 4.5:1 and control edges, focus ring and status icons meet 3:1 in both themes. `muted-foreground` is the lightest text colour.

**F-COL-07** Theme is `system` (default), `light` or `dark`. `system` follows `prefers-color-scheme` live. The choice is per browser; `system` is stored as no value under the existing theme key. `color-scheme` follows the active theme.

## Typography

**F-TYP-01** Fonts: `font-sans` = Inter Variable, then Noto Sans SC, PingFang SC, Microsoft YaHei, system; `font-mono` = JetBrains Mono Variable. `--font-serif` is removed.

**F-TYP-02** Five sizes. Define these and reset the rest (`--text-*: initial`).

| Utility | Size / line | Use |
| --- | --- | --- |
| `text-xs` | 12 / 18 | time, hints, badges. Nothing smaller |
| `text-sm` | 13 / 20 | buttons, lists, tables, controls |
| `text-base` | 14 / 22 | body, messages, settings labels |
| `text-lg` | 16 / 24 | page, sidebar and dialog titles |
| `text-xl` | 20 / 28 | large page title, mobile list title |
| `text-2xl` | 24 / 32 | **display exception**: only the login title and the next-run time on a schedule |

**F-TYP-03** `body` is `text-base text-ink bg-background`.
**F-TYP-04** Weights 400, 500 (controls, row titles) and 600 (titles, names). No others.
**F-TYP-05** Changing numbers use `tabular-nums`. `font-mono` is only for code, paths, commands, ids, logs and key caps.
**F-TYP-06** Migration, applied in one commit and a single pass so no value is mapped twice: `text-2xl` → `text-xl`; `text-lg` → `text-lg`; `text-base` → `text-lg`; `text-sm` → `text-base`; `text-[14px]`, `[13.5px]` → `text-base`; `text-[13px]`, `[12.5px]` → `text-sm`; `text-[12px]` and every smaller arbitrary size → `text-xs`; `[15px]`, `[17px]` → `text-lg`; `[20px]`, `[22px]` → `text-xl`. `text-xs` and `text-xl` keep their names.
**F-TYP-07** Markdown in messages: headings `h1` 16/24, `h2`–`h6` 14/22, all 600; code blocks `font-mono text-xs`; inline code `text-sm font-mono`.

## Sizes

**F-SIZ-01** Spacing uses the 4 px scale: 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 64. The half steps 2, 6, 10, 14 are only for gaps and padding inside a control or row. No arbitrary spacing values.

**F-SIZ-02** Control heights:

| Size | Height | Utility | Use |
| --- | --- | --- | --- |
| `sm` | 28 | `h-7` | in rows, toolbars, chips |
| `md` | 32 | `h-8` | default |
| `lg` | 40 | `h-10` | the one main action of a page or form |
| touch | 36 (field 40) | `touch:h-9` | every control on touch, taking taps over 44 (F-LAY-06); nav rows are drawn 44; neighbours sit 8 apart |

**F-SIZ-03** Radii (override `--radius-xl: 10px`, `--radius-2xl: 12px`; others are Tailwind defaults). Bare `rounded` is not used.

| Utility | Value | Use |
| --- | --- | --- |
| `rounded-xs` | 2 | legend swatch |
| `rounded-sm` | 4 | tags, key caps, inline text actions |
| `rounded-md` | 6 | controls, code wells |
| `rounded-lg` | 8 | list rows, rail items, segmented track, media tiles |
| `rounded-xl` | 10 | containers, groups, tables, menus, toast, composer |
| `rounded-2xl` | 12 | dialogs, palette, sheets (top corners) |
| `rounded-full` | | status badges, chips, switches, meters, people avatars |

**F-SIZ-04** Icons are Lucide only, stroke 1.75 (set once: `svg.lucide { stroke-width: 1.75 }`); 2.25 in status badges, 2 in status glyphs. The global rule must not override the status strokes: a CSS declaration beats the SVG `stroke-width` attribute, so scope the global rule or set the status strokes in CSS, and test the computed value.

| Utility | Size | Use |
| --- | --- | --- |
| `size-3` | 12 | badges, inline meta |
| `size-3.5` | 14 | chips, trees, chevrons, list status |
| `size-4` | 16 | default: buttons, inputs, ledger |
| `size-4.5` | 18 | `lg` button, plugin tile, task row status |
| `size-5` | 20 | rail, `lg` icon button |
| `size-5.5` | 22 | mobile tab bar |
| `size-6` | 24 | empty state |

## Elevation and layers

**F-ELV-01** Define only these shadows (`--shadow-*: initial` first).

| Utility | Value | Use |
| --- | --- | --- |
| `shadow-raised` | `0 1px 2px var(--shadow-color)` | selected segment, active rail item |
| `shadow-floating` | `0 12px 32px var(--shadow-color)` | menus, popovers, toast, selection bar, tooltip |
| `shadow-overlay` | `0 24px 64px var(--shadow-color)` | dialogs, palette, drawers |

**F-ELV-02** Everything else is flat and separated by `border` or surface tokens. No blur or translucency.
**F-ELV-03** Layers: sticky 10, rail and sidebar 20, drawer 40, dialog 50, menu and popover 60, toast 70, tooltip 80.

## Motion

| Id | Rule |
| --- | --- |
| F-MOT-01 | Durations: 120 ms colour and opacity; 160 ms menu, popover, tooltip, toast; 220 ms dialog, drawer, sheet. |
| F-MOT-02 | Easing: `ease-out` = `cubic-bezier(0.16, 1, 0.3, 1)`; drawers `ease-drawer` = `cubic-bezier(0.32, 0.72, 0, 1)`. `--ease-in-out` and the marquee and shimmer animations are removed. |
| F-MOT-03 | Motion only signals a state change or an overlay entering or leaving. No hover or press scaling, ripple, magnetic, metallic, text scramble or shimmer. |
| F-MOT-04 | The only continuous animation is the 1 s linear rotation of `loader-circle`, and the skeleton opacity pulse. |
| F-MOT-05 | `prefers-reduced-motion: reduce` removes transitions, animations and smooth scrolling (the existing global rule stays). Running state remains readable from icon and text. |

## Focus, selection, scrollbars

| Id | Rule |
| --- | --- |
| F-FOC-01 | `:focus-visible` is `2px solid var(--color-ring)`, offset 2. Never removed without an equal replacement. |
| F-FOC-02 | A compound field (composer, search, input with suffix) draws the ring on its outer border through `focus-within`. |
| F-FOC-03 | Focus order follows reading order. An overlay traps focus and returns it to the opener. |
| F-FOC-04 | `::selection` is `accent-soft`. Scrollbars keep the existing thin style with `line2` thumbs. |

## Layout

**F-LAY-01** Define in `@theme`:

| Utility | Value | Use |
| --- | --- | --- |
| `w-rail` | 64 | rail |
| `w-sidebar` | 288 | section sidebar; resizable 240–380 |
| `w-inspector` | 344 | right panel; resizable 304–480 |
| `w-column` | 272 | second list inside main (personas, changed files) |
| `max-w-confirm` | 420 | confirm dialogs |
| `max-w-dialog` | 520 | dialogs |
| `max-w-dialog-lg` | 600 | large dialogs |
| `max-w-palette` | 640 | command palette |
| `max-w-persona` | 720 | prompt editing |
| `max-w-reading` | 768 | inbox item, contact |
| `max-w-transcript` | 808 | transcript, composer |
| `max-w-form` | 848 | settings forms, schedule, goal |
| `max-w-wide` | 960 | model tables, plugin list |

**F-LAY-07** A page column narrower than main is centred in it. Boards draw it at the start; centred is the rule.

**F-LAY-02** A resized width is stored under a new versioned key, so everyone starts at the v2 default.
**F-LAY-03** Page frame: header (min 56) + scrolling body (padding 24 inline, 20 block; blocks 24 or 28 apart) + optional bar. Only panes scroll; the shell never does.
**F-LAY-04** Breakpoints: compact `< 768` (`max-md:`), medium 768–1199, wide `≥ 1200` (`--breakpoint-wide: 75rem`, `wide:`). The right panel is docked only when wide. Behaviour per IA-19.
**F-LAY-05** Components that live in panes respond to their container, not the viewport (for example, a preference row stacks below 34rem). Nothing scrolls horizontally except tables, code and chip rows inside their own box.
**F-LAY-06** Touch: `@custom-variant touch` matches `(max-width: 767px), (pointer: coarse)`. Under it every interactive target is at least 44 × 44, either by size or by an expanded hit area (hit areas of neighbours never overlap), and text inputs use 16 px type to avoid focus zoom (the only non-scale size, set in the Input component).

## Drift rules

Checked by `tools/ops/ui-drift.ts` (`bun run check:ui-drift`, part of `bun run check`), added by the foundation code layer.

Patterns are regular expressions; `\|` inside the table is the Markdown escape for `|`.

**F-DR-00 Scope**: `apps/web/src/**`, `packages/ui/src/**`, `packages/sdk/src/ui/**`, `plugins/*/src/ui*.{ts,tsx}`; excluding `*.test.*` and generated files.

| Id | Fails on | Pattern or condition | Exempt |
| --- | --- | --- | --- |
| F-DR-01 | palette classes | `\b(bg\|text\|border(-[trblxyse])?\|ring\|fill\|stroke\|outline\|from\|via\|to\|divide\|accent\|caret\|decoration\|placeholder\|shadow)-(slate\|gray\|zinc\|neutral\|stone\|red\|orange\|amber\|yellow\|lime\|green\|emerald\|teal\|cyan\|sky\|blue\|indigo\|violet\|purple\|fuchsia\|pink\|rose)-\d{2,3}\b` and `\b(bg\|text\|border)-(white\|black)\b` | |
| F-DR-02 | literal colours | `#([0-9a-fA-F]{8}\|[0-9a-fA-F]{6}\|[0-9a-fA-F]{3,4})\b` or `\b(rgb\|rgba\|hsl\|hsla\|oklch)\(` in a string | |
| F-DR-03 | off-scale type | `text-\[\d`, `leading-\[`, `text-(3xl\|4xl\|5xl\|6xl\|7xl\|8xl\|9xl)\b`, `font-(thin\|extralight\|light\|bold\|extrabold\|black)\b`; `text-2xl` outside the login page and the schedule detail (F-TYP-02) | |
| F-DR-04 | renamed or removed tokens | any utility in F-COL-03 or F-COL-04 "Old", matched as a whole colour name (`bg-accent` fails, `bg-accent-soft` passes); `(bg\|text\|border)-[a-z0-9-]+/\d+` on a token colour, `\bglass(-strong\|-thin)?\b` | |
| F-DR-05 | raw controls | `<(button\|input\|textarea\|select\|dialog)\b` or `<motion\.(button\|input)` | `packages/ui/**`; `<input type="file">` that is visually hidden |
| F-DR-06 | hand-rolled roles | `role="(dialog\|alertdialog\|menu\|listbox\|tablist\|switch\|radiogroup\|tooltip)"` | `packages/ui/**` |
| F-DR-07 | off-scale shape | `rounded-\[`, bare `\brounded\b` in a class string, `rounded-(3xl\|4xl)`, `shadow-\[`, `shadow-(sm\|md\|lg\|xl\|2xl)\b` | |
| F-DR-08 | browser dialogs | `\bwindow\.(alert\|confirm\|prompt)\(` | |
| F-DR-09 | decorative effects | `backdrop-blur`, `bg-gradient-`, `bg-linear-`, `animate-(marquee\|shimmer\|bounce\|ping)` | |

**F-DR-10** An exemption is a comment on the preceding line, `ui-drift-allow F-DR-NN: <reason>`; valid reasons are canvas or video drawing that cannot read CSS variables, and third-party markup. Reviews reject other uses.
**F-DR-11** Existing violations are recorded as per-file counts in the script, like the file-budget ceilings. A count may only fall; a stale entry fails the check. The top layer of the stack leaves no entries.
