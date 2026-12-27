# WebUI

The WebUI is an IM-first administrator workspace. It uses the existing beUI-derived
components, Tailwind theme tokens, TanStack Router, and TanStack Query.

## Routing and module layout

TanStack Router generates `src/route-tree.gen.ts`. Routes are organized by pathless
route groups:

```text
routes/
  (messaging)/
    index.tsx
    chat.$sessionId.tsx
    _modules/
  (system)/
    diagnostics.tsx
    plugins.tsx
    policies.tsx
    settings.tsx
    _modules/
  _modules/
    shell/
    ui/
    lib/
    hooks/
```

- `(messaging)` owns the empty content state and deep-linkable chat session route.
- `(system)` owns plugins, settings, model policies, and diagnostics.
- Components, hooks, and helpers used by only one route group live under that group's
  `_modules` directory. Shared shell modules live under `routes/_modules`.
- `_modules` is ignored by the router generator and must not contain route files.

The root route owns the global shell and the nested `Outlet`.

## Layout and navigation

WebUI v2 is **in progress**: a stack of pull requests on `main` replaces the shell and pages
described here. The target design, including the navigation, route table and redirects, is the
[WebUI v2 specification](../design/webui-v2/README.md)
([ADR 0021](../adrs/0021-webui-v2-design-system-and-ia.md)). Follow the specification for new UI
work.

Until the stack lands, the shell is an icon rail (a bottom tab bar below 768 px), one resizable
sidebar per section (232–380 px) and the routed content. There is no global top bar. The log dock
opens from the rail or with `Ctrl` + backquote.

## Sidebar

Each section (chats, workspace, goals, tasks, users, groups, requests, memories, plugins,
settings) has its own rail destination, routes and sidebar. Selecting a user, group or request
navigates to its detail route. The Requests destination shows the pending request count.

### Chats

The Chats panel organizes stable chat objects above their Tsukaima sessions.

- Expanding a chat object reveals its sessions without changing the content route.
- Selecting a child navigates to `/chat/$sessionId`.
- Session actions support open, rename, archive/restore, create another session, and
  designate a receiving session.
- A receiving badge identifies the session used for subsequent external messages. The
  selected browser session and receiving session are separate states.
- Drag-and-drop between chat objects is intentionally not supported.
- Creating a local chat creates a WebUI chat object and session only. It does not create
  an external QQ chat.

### Users, Groups, and Requests

- Users show canonical identities, aliases, trust/notes, linked private chats, and shared
  groups. Opening a linked chat is an explicit navigation action.
- Groups show known members, sessions, and profile identifiers. Group management is
  shown as unavailable until a real permission-aware action surface exists.
- Requests show pending or processed events with requester, target group, comment, and
  state. Approve/reject is enabled only while the channel is connected. Confirmation
  names the external target, and timeouts remain visibly uncertain.

## Chat content

The session header identifies the chat object, session, channel, receiving state, and
channel connection state. Archived sessions are read-only.

The transcript renders persisted inbound/outbound messages and durable assistant
entries. Text, image, and sticker metadata are shown with explicit fallbacks for
unsupported content. Delivery state is shown for self-authored messages.

Chat sessions are read-only in the WebUI. External private/group chats show the channel
connection state but never send back to the external target from the browser. Local chats
remain available for inspection only.

Only workspace sessions keep a composer. It appends a WebUI envelope to the selected
workspace session and starts a Tsukaima turn; the composer does not render destination or
capability hint copy below the input.

Drafts are stored per session in local storage. A failed or uncertain external send is
not retried automatically.

## Data and RPC

The WebUI uses real domain data and durable transcript entries:

- `admin/chats/*` for chat objects and local chat creation.
- `admin/sessions/*` for session metadata, transcript reads, messages, and session
  lifecycle.
- `admin/users/*` and `admin/groups/*` for directory views.
- `admin/requests/*` for request review and decisions.
- `admin/inbox/list` for the unified operator inbox read model.
- `admin/diagnostics/status` for the real transport state and runtime diagnostics.
- Plugin RPC (through `admin/plugins/rpc`) for server-side model discovery through an
  OpenAI-compatible provider plugin. The host-level `admin/settings/models` endpoint was removed.
  provider's `/models` endpoint. The browser never receives the provider API key.

No unread, unconfigured, or unsupported action is represented as working. Missing
transport capabilities are disabled with an explanation.

## Localization

Paraglide compiles the `en` and `zh-cn` message files under `apps/web/messages`. The
Settings page exposes the available interface languages and stores the choice in the
browser's local storage. Changing it reloads the document so every route and shell
component resolves messages in the selected locale. The startup locale is also written
to the document's `lang` attribute. This is a browser preference and does not modify
the server-side runtime settings shared by the deployment.

## Message routing

See ADR 0007. New external messages go only to the active receiving session of their
chat object. The receiving designation affects future messages only. Deduplication uses
both a durable receipt and `(chat_object_id, platform_message_id)`.

Activity windows flush after six seconds of inactivity. Windows that were collecting at
shutdown are resumed after restart, so a single external message can still produce a
turn without waiting for another message.

## Unified inbox feed

`admin.inbox.list({ handledSince? })` is a read-only, admin-authenticated projection over the
six sources that wait on operator action: `task` (`waiting_input`), `voice` (active realtime
session with a `pendingApproval`), `goal` (`needs_attention`), `request` (`pending`), `memory`
(single aggregated review item when any memory is `pending`), and `upgrade` (newest upgrade
record in `ready`). It stores no state of its own and isolates source errors into
`failedSources` so one failing adapter never fails the feed.

`handled` merges resolved contact requests (`approved` / `rejected`) and
`agent_task.input_supplied` audit records since `handledSince` (capped at 7 days, newest first,
at most 50 entries, without message content). Task items report `resumable: false` when no live
in-memory input waiter exists (for example, after a restart). Actions continue to go through each
source's existing RPC procedure, and source changes emit coalesced `inbox.changed` live events
on the SSE stream.

`admin.tasks.supplyInput` does not accept an operator `note` yet: the SDK input waiter return
shape and MCP's `ElicitResult` protocol (`accept` / `decline` / `cancel`) have no field to
deliver a freeform note alongside an approval or answer.

## Known limitations

- Model responses generated from external channel messages are visible in the WebUI but
  are not yet automatically sent back through OneBot.
- Chat-list previews use indexed domain messages. An assistant-only latest turn may not
  appear as the parent preview until another indexed message arrives.
- OneBot implementations differ in group-management and request behavior. The UI only
  advertises friend/group request decisions exposed by the current channel facade.
- There is no unread-count schema yet, so the UI does not invent one.
