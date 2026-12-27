# ADR 0020: WebUI v2 — One Design System and a Task-Shaped Information Architecture

- Status: Accepted (design approved; implementation in progress as a stack of pull requests on `main`)
- Date: 2026-12-28
- Basis:
  - [WCAG 2.2](https://www.w3.org/TR/WCAG22/): text contrast (1.4.3), non-text contrast (1.4.11), target size (2.5.8), focus visibility (2.4.7).
  - [WAI-ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/): keyboard and role patterns, provided by the `@ui-sdk/react` headless primitives.
- Supersedes:
  - [WebUI product and interface design](../design/webui-design.md)
  - [WebUI editorial redesign](../design/webui-editorial-redesign.md) and its [implementation guide](../design/webui-editorial-implementation-guide.md)
- Related:
  - [WebUI v2 specification](../design/webui-v2/README.md)
  - [ADR 0009: Chat–Workspace Separation](./0009-chat-workspace-separation.md)
  - [ADR 0011: Goal Execution Surface](./0011-goal-execution-surface.md)
  - [ADR 0019: Agent Tasks Manager](./0019-agent-tasks-manager-and-explicit-auto-detach.md)

## Context

The WebUI grew one feature at a time. Measured on the tree this ADR was written against:

1. **Navigation mirrors the database.** The rail has up to 12 unlabelled icons plus pinned plugins. Users, groups and requests are three sections over one set of people; schedules, background tasks and goals are two sections answering one question ("what is it doing?"). Items that wait on the operator are spread over four pages.
2. **Two or three of everything.** `@tsukaima/ui` ships two switches, two tab sets, an `Editorial*` layer beside a `motion` layer, seven button variants and seven button sizes, and about 6,500 lines that nothing outside the package imports. The WebUI adds its own modal, save bar, number field and avatar.
3. **Styling drifts.** About 660 arbitrary `text-[Npx]` sizes, about 180 raw palette classes, and about 200 raw `button`, `input`, `textarea` and `select` elements in app and plugin code.
4. **Behaviour differs per page.** Save, confirm, error and status wording are decided locally, so the same state has several names and some destructive actions have weaker guards than harmless ones.

## Decision

1. **The specification in [`docs/design/webui-v2/`](../design/webui-v2/README.md) is binding** for the WebUI, the shared UI package, the plugin SDK UI and plugin panels. Every normative rule has a stable id that reviews cite.
2. **Six labelled destinations**: Inbox, Chats, Workspace, Tasks, Library, Contacts, plus search (`Ctrl K`), pinned plugins, Plugins and Settings. Old URLs redirect; none returns "not found".
3. **One token set** (`app.css`): quiet neutrals taken from the logo, colour only for state, a five-step type scale, three control heights plus a 44 px touch height, light and dark.
4. **One component per job** in `@tsukaima/ui`, built on `@ui-sdk/react` behaviour, re-exported by `@tsukaima/sdk/ui` for plugins. Superseded and unused components are deleted, not deprecated in place.
5. **One status vocabulary and one run ledger** for chats, workspaces, tasks, goals and plugins.
6. **One set of interaction rules**: immediate or draft surfaces, undo for reversible actions, confirmation for irreversible ones, errors that replace only the failed block.
7. **Drift is checked by script** with a ratchet that only goes down.
8. **Delivery is a stack of pull requests on `main`**: each layer builds on the one below and is reviewable alone. `main` carries v2 only once the stack lands.

## Consequences

- Page work starts from shared parts; a missing part is added to `@tsukaima/ui`, never copied into a page.
- Plugin UI changes with the host: the `Editorial*` names, `StatusDot`, `StatGrid`, `Alert` and several `Button` variants are removed from the SDK in the same stack. Plugins are first-party, so no compatibility shim is kept.
- Token utilities and type-scale names are renamed once, mechanically, in the lowest code layer. Text utilities change meaning (`text-sm` becomes 13 px), so that rename cannot be split across layers.
- URLs change for tasks, goals, contacts, memories and several settings pages. Redirect routes preserve bookmarks and links already stored in chats or notifications.
- Parts of the approved design need backend work that does not exist yet (for example a media listing API and a unified Inbox query). Until it does, the corresponding entry or control is not rendered.
- Decorative motion (magnetic, metallic, ripple, hover scaling, shimmer) is removed. Motion is limited to state changes and overlays and respects reduced motion.
