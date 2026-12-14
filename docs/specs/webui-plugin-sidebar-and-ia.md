# WebUI Plugin Sidebar & Information Architecture Redesign

**Status:** Approved implementation specification, 14 December 2026  
**Prototype:** [../design/prototypes/plugin-sidebar-ux.html](../design/prototypes/plugin-sidebar-ux.html)  
**Visual System:** [../design/webui-editorial-redesign.md](../design/webui-editorial-redesign.md) ("Paper & Ink Editorial")  
**Scope:** `@tsukaima/sdk/ui`, `apps/web` (`AdminShell`, `AppRail`, `Settings`, `Plugins`, `Memories`), and built-in plugin UI metadata across `plugins/*/src/ui.tsx`.

---

## 1. Problem Statement & Current Boundary

As Tsukaima expanded from a messaging bot into an embodied agent platform (Device Control, Scoped Memory VFS, Sticker & Meme library, Speech Studio, ACP runtimes, MCP servers), the WebUI information architecture fractured in four concrete ways:

1. **Workbenches trapped inside `/settings`**: All 11 plugins render inside `/settings/plugins/$pluginId` under a `max-w-4xl` column. Heavy interactive surfaces (`device-control`, `sticker-meme`, `speech-generation`, `mcp`, `acp`) share the exact same narrow template as simple key/value provider configs (`image-generation`, `video-generation`, `media-understanding`).
2. **Duplicate shell sidebars & mobile routing bug**: `AdminShell` manages a resizable (`232–380px`) sidebar for Chats, Workspace, Tasks, Users, Groups, and Requests, whereas `SettingsLayout` renders a second hardcoded `232px` sidebar. On viewports `< 768px`, `SettingsLayout` computes `detail = pathname !== "/settings" && pathname !== "/settings/"`, making the General settings form completely unreachable on mobile.
3. **Fragmented and redundant navigation entries**:
   - `MoreMenu` exposes standalone links to Plugins (`/settings/plugins`) and Memories (`/settings/memories`), which immediately jump back inside the Settings layout.
   - `/settings/channels` is only a filtered `<PluginListPage channelsOnly />`; clicking a channel plugin jumps to `/settings/plugins/$pluginId`, shifting active sidebar highlight away from Channels.
   - `/settings/tools` contains only `ToolCompressionSettings`, creating a naming mismatch with MCP/Skills tools.
4. **Noisy `PluginDetail` chrome & lack of Plugin Sidebar**:
   - Built-in/first-party plugins display a redundant "Control panel: Open / Close" `PreferenceRow` and push the primary panel below capabilities chips (`tools`, `rpcMethods`, `modelProviders`, `permissions`).
   - `PanelHost` stores active panel selection in local `useState` without URL synchronization, preventing deep linking and refresh persistence.
   - Plugins have no way to declare a dedicated sidebar or full-bleed workspace canvas inside `AdminShell`.

---

## 2. Target Information Architecture

### 2.1 Unified `AdminShell` Single-Sidebar Architecture

`AdminShell` (`apps/web/src/routes/_modules/shell/admin-shell.tsx`) is the sole owner of the desktop resizable sidebar (`232–380px`, persisted in `localStorage`) and mobile two-pane stack (`sidebar` vs `content`).

- `ShellSection` expands to: `"chats" | "workspace" | "tasks" | "users" | "groups" | "requests" | "memories" | "plugins" | "settings" | null`.
- `SettingsLayout` no longer renders its own `<aside>`. `/settings` routes render directly inside `AdminShell`'s `<main>` region, sharing identical width, resize handle, and mobile back navigation.
- Mobile `/settings` fix: `/settings` acts as the mobile directory/list route (`isMobileContentPath("/settings") === false`), while `/settings/general` is the explicit General settings route (`isMobileContentPath("/settings/general") === true`). On desktop, `/settings` renders `SettingsPage` directly so existing bookmarks continue to work without an extra hop.

### 2.2 First-Class Navigation (`AppRail`) & Pinned Workbenches

Desktop `AppRail` (`52px` left rail) promotes high-frequency data and extension workspaces out of `/settings`:

1. **Core workspaces**: Chats (`/`), Workspace (`/workspace`), Tasks (`/tasks`), Users (`/users`), Groups (`/groups`), Requests (`/requests`), **Memories (`/memories`)**, **Plugins (`/plugins`)**.
2. **Pinned Plugin Workbenches** (below a hairline separator when non-empty): Users can pin/unpin any `pinnable` workbench plugin (persisted in `localStorage` under `tsukaima.webui.pinned-plugins.v1`). Clicking a pinned icon navigates directly to `/plugins/$pluginId`.
3. **System utilities (bottom)**: Settings (`/settings`), Live Logs (`Ctrl+\``), More menu (account, theme toggle, mobile overflow links).

### 2.3 Clean Settings Governance (`/settings/*`)

Settings is scoped strictly to system preferences, model routing, conversation governance, and runtime maintenance:

- **Preferences**: General (`/settings/general`)
- **Agent Core**: Models & Routing (`/settings/models` — includes quick hairline links to enabled multimodal plugins), Sessions & Policies (`/settings/policies` — integrates `ToolCompressionSettings`), Prompts & Persona (`/settings/prompts`)
- **Operations**: Updates (`/settings/upgrades`), Maintenance (`/settings/maintenance`)

**Backward-compatible redirects**:
- `/settings/plugins` → `/plugins`
- `/settings/plugins/$pluginId` → `/plugins/$pluginId`
- `/settings/channels` → `/plugins?surface=channel`
- `/settings/memories` → `/memories`
- `/settings/tools` → `/settings/policies`

---

## 3. SDK Contract: Plugin Surface, Layout & Sidebar (`@tsukaima/sdk/ui`)

All new fields on `PluginUiModuleDefinition` are optional and 100% backward-compatible.

```ts
export type PluginUiSurface = "workbench" | "channel" | "extension";
export type PluginUiLayout = "narrow" | "wide" | "fullbleed";

export type PluginSidebarDefinition =
	| { readonly mode: "none" }
	| { readonly mode: "panels" }
	| { readonly mode: "custom"; readonly component: ComponentType };

export interface PluginUiModuleDefinition {
	readonly displayName?: (t: (key: string) => string) => string;
	readonly description?: (t: (key: string) => string) => string;
	readonly icon?: PluginPanelIcon;
	readonly i18n?: PluginI18nSource;
	readonly surface?: PluginUiSurface;
	readonly layout?: PluginUiLayout;
	readonly pinnable?: boolean;
	readonly sidebar?: PluginSidebarDefinition;
	readonly panels: readonly PluginPanelDefinition[];
}
```

### 3.1 Three Scenario Layout Modes

| Surface / Scenario | `layout` | `sidebar.mode` | Host Behavior |
| :--- | :--- | :--- | :--- |
| **Full-bleed Workbench** (`device-control`) | `"fullbleed"` | `"panels"` or `"custom"` | Host renders uniform plugin sidebar header (`← Plugins`, title, Pin toggle) + plugin sidebar inside `AdminShell` `<aside>`. Main canvas uses full width with compact chrome. |
| **Wide Workbench** (`sticker-meme`, `speech-generation`, `mcp`, `acp`) | `"wide"` | `"panels"` or `"custom"` | Dedicated plugin sidebar inside `AdminShell` `<aside>`; main content uses `max-w-5xl` wide reading/grid container. |
| **Channel / Lightweight Extension** (`onebot-napcat`, `image-generation`, `video-generation`, `media-understanding`, `skills`, `proactive-scheduler`) | `"narrow"` | `"none"` | Keeps the searchable Plugins Hub list in `AdminShell` `<aside>` for rapid switching between plugins; main content uses `max-w-3xl` editorial column. |

### 3.2 URL-Synced Panel Navigation (`PluginNavigationApi`)

`PluginPanelContextValue` gains an optional `navigation` API (exposed via `usePluginNavigation()`):

```ts
export interface PluginNavigationApi {
	readonly activePanelId: string | undefined;
	readonly subView: string | undefined;
	setActivePanelId(panelId: string): void;
	setSubView(view: string | undefined): void;
}
```

`/plugins/$pluginId` validates optional search parameters `?panel=<id>&view=<subview>` and wires them into `PluginPanelProvider`, enabling refresh-safe deep links and direct sidebar-to-panel switching without duplicating local tab bars.

---

## 4. `PluginDetail` & `Memories` UX Refinement

1. **Eliminate redundant control-panel toggle**: Built-in and first-party plugins mount their primary panel immediately with no "Control panel: Open / Close" row. Third-party plugins retain the explicit security consent modal before mounting untrusted UI.
2. **Demote low-frequency capabilities metadata**: `PluginCapabilitiesSection` (`tools`, `rpcMethods`, `modelProviders`, `permissions`) moves into a collapsible `<details>` / disclosure section at the bottom of the plugin view (or dedicated capabilities drawer) so configuration and live operations appear above the fold.
3. **Memories Sidebar**: `/memories` gains a dedicated `MemoriesSidebar` inside `AdminShell` offering scope filters (`all`, `global`, `persona`, `user`, `conversation`, `project`) and a quick `pending` review filter synced via `/memories?scope=...&status=...`.

---

## 5. Rollout & Verification Criteria

1. **SDK tests**: `resolvePluginUi` preserves defaults (`surface: "extension"`, `layout: "narrow"`, `sidebar: { mode: "none" }`, `pinnable: false`) and explicit workbench overrides; `usePluginNavigation()` works with and without host navigation wiring.
2. **WebUI tests**:
   - All existing SSR plugin panel tests (`apps/web/src/plugins/plugin-panels.test.tsx`) and memory page tests pass.
   - Surface classification (`workbench` / `channel` / `extension`), pinned-plugin persistence, and cleaned `PluginDetail` rendering are covered by unit tests.
3. **Repo gates**: `bun run check:budget`, `bun run lint`, `bun run format:check`, `bun run typecheck`, `bun test`, and `@tsukaima/web` production `vite build` all pass with zero errors.
