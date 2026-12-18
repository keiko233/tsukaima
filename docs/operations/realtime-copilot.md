# Realtime Co-Pilot operations

This guide covers the operator-facing Realtime Co-Pilot surface: the admin RPC namespace,
browser control WebSocket, unload beacon, edge-redacted vision pipeline, tool and approval
gates, and shutdown behavior.

Related documents:

- [Realtime Co-Pilot and Gemini Live Interactions spec](../specs/realtime-copilot-and-live-interactions.md)
- [Embodied Device and Game Control spec](../specs/embodied-device-control.md)
- [Privacy and synthetic data](privacy.md)
- [Production runbook](runbook.md)

## 1. Endpoints and access

| Surface | Purpose | Required checks |
| --- | --- | --- |
| `/rpc/admin/realtime/*` | Manage sessions, invoke tools, and resolve approvals. | Admin session cookie; oRPC admin middleware. |
| `GET /ws/realtime/session?realtimeSessionId=<rtc_...>` | Browser control WebSocket for media, heartbeat, redacted frames, and tool/approval events. | Admin session cookie; trusted `Origin`; not `Sec-Fetch-Site: cross-site`; existing session id. |
| `POST /api/realtime/beacon-stop` | Unload teardown from `navigator.sendBeacon`. | Trusted `Origin`; not `Sec-Fetch-Site: cross-site`; `text/plain` JSON with a valid 256-bit `teardownToken`. |

Forward WebSocket upgrades for `/ws/realtime/session` and `POST` requests for
`/api/realtime/beacon-stop` through the reverse proxy, in addition to `/api`, `/rpc`, `/events`,
and the WebUI. Configure the proxy's exact public origin in `TSUKAIMA_WEB_ORIGIN` or
`TSUKAIMA_TRUSTED_ORIGINS`, and serve the surface over HTTPS at `<public-origin>`.

The WebSocket rejects unauthenticated upgrades, cross-origin or cross-site requests, unknown
sessions, messages above 2 MiB, and malformed control messages. The beacon endpoint caps bodies at
4 KiB, accepts `text/plain` payloads, and returns `400` for malformed payloads and `403` for a
failed origin check, an unknown session, or a well-formed but incorrect teardown token.

`admin.realtime.createSession` returns a session ticket containing the short-lived provider
credential, control WebSocket path, hard deadline, and one-time teardown token. Treat the ticket as
a secret: it is not written to logs or audit payloads.

## 2. Liveness, teardown, and recovery

- The server sends a control WebSocket ping every 10 seconds.
- An unexpected WebSocket close stops the session immediately. A silent network drop or browser
  crash is reaped after 25 seconds without a heartbeat; the reaper checks every 5 seconds.
- A session also stops at its hard deadline. `maxDurationSeconds` is 60-3600 seconds and defaults
  to 900 seconds.
- The unload beacon compares the 256-bit `teardownToken` with a constant-time check. A valid
  beacon stops the session but never replaces the admin/origin checks.
- Session teardown revokes every provider credential issued for the session, cancels the upstream
  interaction when orphaned, releases all target leases, disposes pending approvals, closes
  control sockets, and finalizes usage accounting exactly once.
- Graceful server shutdown stops the realtime coordinator before storage and process teardown; it
  revokes credentials, cancels interactions, releases leases, and logs the active/stopped counts.

## 3. Privacy model

The server does not open or retain a raw device screen capture stream. Realtime device vision is a
pull path:

1. The frame poller calls `device.fast_path.observe` at 1 FPS with `privacyFailClosed: true`,
   `annotateSom: false`, and `includeUiTree: false`.
2. The edge device agent must apply Layer 0 and self-UI redaction before returning the image. The
   server accepts only that edge-returned, already-redacted frame.
3. Redacted frames are forwarded transiently to the browser control socket and the optional
   server-owned provider WebSocket. No raw frame is persisted.
4. If the edge reports a privacy block or the live fence is unavailable, the server drops the
   image bytes, stores a blocked fence entry that cannot be used for actions, emits
   `realtime.frame.privacy_blocked`, and clears any provider video frame.

The bounded frame ring keeps at most 16 metadata/candidate snapshots for action reference, with a
5-second live lookup window. It does not store image bytes. `realtime_device_inspect` returns at
most 25 bounded candidates in a payload below 6 KiB, not the raw UI tree.

Do not enable realtime on an edge target whose agent cannot enforce redaction and focus/dual-fence
reporting. A missing live fence fails closed for both frames and actions.

## 4. Stale-call and approval flow

Every model tool call receives a matching `function_result`. Stale, rejected, or failed calls
return `is_error: true` with a stable `code` and `reason`; a rejected call never leaves the model
waiting in `requires_action`.

Before a device action or Goal mutation runs, the server checks:

- voice barge-in / speech-epoch advancement;
- a fresh, non-privacy-blocked reference frame `<= 5` seconds old;
- target ownership: a Goal in `pending`, `running`, or `cancelling` rejects the action with
  `GOAL_ACTIVELY_OWNING_TARGET`, while a `waiting` Goal is deferred by the shared target lease;
- live focus-window hash, active app, dual fence, and a non-sensitive/non-blocked/non-self-UI
  window;
- risk classification for the requested action or Goal control.

The realtime runtime and `GoalRunner` share one `TargetExecutionLeaseManager`. Normal actuation
holds a 4.5-second lease; an approval hold is upgraded to 16 seconds. `GoalRunner` reschedules a
leased target after 250 ms instead of spinning or running concurrently.

Risky actions require two-phase operator approval. This includes forbidden key chords, candidates
with risk tags, shell-risk typed text, terminal submit/paste, blind coordinate clicks on a
high-risk screen, and Goal `start`, `resume`, emergency `stop`, or any `steer` mode.

1. `admin.realtime.invokeTool` returns promptly with `pendingConfirmation: true`, an `approvalId`,
   and `status: awaiting_operator_ui_approval`.
2. Only one approval may be pending at a time. The pending approval blocks further mutating
   realtime calls with `APPROVAL_PENDING_MUTEX` and expires after 15 seconds.
3. The operator resolves it with `admin.realtime.resolveApproval` (`approve` or `deny`). On
   approval, the server re-verifies the live fence, window state, frame privacy, and Goal status
   before dispatching. Denial or expiry releases the hold lease without dispatching.

## 5. Tool and capability isolation

The realtime surface mount is constructive: only the three reserved realtime tools are exposed to
the realtime model:

- `realtime_device_inspect`
- `realtime_device_act`
- `realtime_goal_control`

Chat, workspace, goal, and maintenance surfaces cannot see these tools. Conversely, the realtime
surface cannot use arbitrary plugin/MCP, chat, coding, workspace, shell, or administrative tools.

Realtime chains request only `chat.reply`, `memory.read`, `device.observe`, `device.act`,
`goal.create`, and `goal.control`. The following capabilities are permanently denied on the
realtime surface and inherited by derived Goals:

`device.shell`, `code.run`, `code.run.network`, `workspace.read`, `workspace.write`,
`workspace.exec`, `admin.host`, `admin.config`, `admin.runtime`, `admin.mcp`, `memory.write`,
`subagent.spawn`, and `plugin.invoke`.

The tool names `device_exec` and `device-control.exec` are also permanently denied. A Goal started
from a realtime session is created from the realtime AuthChain, strips `device.shell` from its
allowed capabilities, and removes `device_exec` / `device-control.exec` on start and recovery.
Approved non-shell device steps remain available.

Actions against Tsukaima's own WebUI, sensitive or blocked apps, or a drifted window/fence are
rejected rather than sent to the edge. Goal control is scoped to the realtime session's target;
operations on another Goal or target are denied.

## 6. Audit and diagnostics

The admin RPC middleware audits `createSession`, `refreshToken`, `stopSession`, `invokeTool`, and
`resolveApproval`; `list` and `status` are read-only and not audited. Session create/supersede/stop,
approval resolution/expiry, and Goal control also write domain audit records with identifiers,
outcomes, and reason codes, never credentials or raw frames.

Use `admin.realtime.list` and `admin.realtime.status` to inspect active sessions, deadlines, and
pending approval metadata. Use `admin.realtime.stopSession` for immediate operator teardown when a
browser cannot send the unload beacon.
