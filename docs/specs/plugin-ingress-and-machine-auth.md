# Plugin SDK Single-Port Ingress and Better Auth Machine Tokens

## Context and Problem

Historically, Tsukaima plugins that needed inbound HTTP callbacks or reverse WebSocket transports had to take one of two ad-hoc paths:

1. Hardcode plugin-specific callback routes directly in `apps/server/src/app.ts` (for example `MCP_OAUTH_CALLBACK_PATH`).
2. Spin up a standalone `Bun.serve` listener on a separate TCP port (for example `plugins/device-control` on `7425` or `plugins/onebot-napcat` reverse WS) with bespoke `accessToken` configuration, custom timing-safe comparisons, and separate TLS/reverse-proxy rules.

Both patterns fracture deployment behind reverse proxies or tunnels, risk `EADDRINUSE` races across plugin hot reloads, and duplicate authentication outside `AuthService` (`Better Auth`).

## Goals

1. **Single-Port HTTP & WebSocket Multiplexing (`context.ingress`)**: Allow authorized plugins to mount HTTP handlers under `/api/plugins/<pluginId>/<subpath>` and WebSocket endpoints under `/ws/plugins/<pluginId>/<subpath>` directly on the main Tsukaima Elysia/Bun listener (`config.host:config.port`).
2. **Automatic Lifecycle & Quarantine Cleanup**: When `PluginHost` stops, reloads, or quarantines a plugin, all HTTP/WebSocket routes and active WebSocket connections owned by that `pluginId` are torn down atomically.
3. **Unified Better Auth & Scoped Machine Tokens**:
   - Enable `bearer()` from `better-auth/plugins` in `AuthService` so `Authorization: Bearer <session_token>` works identically to Better Auth session cookies for CLI and programmatic admin clients.
   - Add durable, revocable, least-privilege machine tokens (`auth_machine_tokens` table, `tsk_m_*` prefix, SHA-256 hashed at rest, bound to `auth_user.id`) with explicit `scopes` (for example `["ingress:device-control"]`) so unattended edge daemons (`@tsukaima/device-node`) never require long-lived full-admin browser sessions.
4. **CSWSH & Fail-Closed Security**:
   - Require manifest permissions `ingress.http` and `ingress.ws` to register routes, and require `ingress.public` before any route can opt into `{ mode: "public" }` unauthenticated access.
   - Enforce `Origin` validation against `trustedOrigins` whenever a WebSocket upgrade authenticates via browser cookies rather than an explicit `Authorization: Bearer` header.
   - Never persist or log plaintext machine token secrets; return the raw `tsk_m_*` secret only once at creation time.

## Architecture

### 1. Database Schema (`0029_auth_machine_tokens.sql`)

Table `auth_machine_tokens`:
- `id` (`text`, PK): Stable token identifier (`mtok_<uuid>`).
- `user_id` (`text`, NOT NULL, FK -> `auth_user.id` ON DELETE CASCADE): Owning Better Auth administrator.
- `name` (`text`, NOT NULL): Human-readable label (for example `"Linux Gaming PC Node"`).
- `token_prefix` (`text`, NOT NULL): Non-secret display prefix (`tsk_m_<8chars>`) shown in WebUI lists and audit trails.
- `token_hash` (`text`, NOT NULL, UNIQUE): Hex SHA-256 digest of the full secret token.
- `scopes_json` (`text`, NOT NULL): JSON string array of granted scopes (for example `["ingress:device-control"]`).
- `created_by_plugin_id` (`text`, nullable): Optional plugin id when issued via a plugin's scoped token helper.
- `last_used_at` (`integer`, `timestamp_ms`, nullable) and `last_used_ip` (`text`, nullable).
- `expires_at` (`integer`, `timestamp_ms`, nullable) and `revoked_at` (`integer`, `timestamp_ms`, nullable).
- `created_at` (`integer`, `timestamp_ms`, NOT NULL).

### 2. Plugin SDK Surface (`@tsukaima/sdk`)

Permissions:
- `ingress.http`: Register HTTP routes under `/api/plugins/<pluginId>/*`.
- `ingress.ws`: Register WebSocket routes under `/ws/plugins/<pluginId>/*`.
- `ingress.public`: Register `{ mode: "public" }` unauthenticated routes (for example OAuth callbacks or externally signed webhooks).
- `ingress.tokens`: Issue, list, and revoke machine tokens strictly locked to `ingress:<pluginId>`.

`PluginContext.ingress` (`PluginIngressRegistry`):
- `registerHttp(subpath, options)` -> returns disposer `() => void`.
- `registerWebSocket(subpath, options)` -> returns disposer `() => void`.
- `httpPath(subpath)` / `wsPath(subpath)` / `httpUrl(subpath)` / `wsUrl(subpath)`: Canonical endpoint helpers derived from `config.publicUrl`.
- `issueToken({ name, expiresInDays? })`, `listTokens()`, `revokeToken(tokenId)`: Plugin-scoped machine token helpers locked to scope `ingress:<pluginId>`.

### 3. Authentication Precedence on Ingress Requests

For any `/api/plugins/:pluginId/*` or `/ws/plugins/:pluginId/*` request:
1. Resolve matching registered route on a started plugin; return `404` if absent.
2. If route policy is `{ mode: "public" }`, pass `{ kind: "anonymous", actorId: "anonymous", scopes: [] }`.
3. Otherwise inspect credentials in strict order:
   - `Authorization: Bearer tsk_m_...` (or `?access_token=tsk_m_...` on WebSocket upgrade when headers are unavailable): verify against `auth_machine_tokens` (timing-safe hash verification, non-revoked, non-expired). Requires `policy.mode === "scoped"` and matching scope (`*`, `ingress:*`, or exact `policy.scope`); rejected with `403` on `{ mode: "admin" }` or mismatched scope!
   - Better Auth session (`Authorization: Bearer <session_token>` via Better Auth `bearer()` plugin, or `tsukaima` session cookie): satisfies both `{ mode: "admin" }` and `{ mode: "scoped" }`. When authenticated via `Cookie` on a WebSocket upgrade, `Origin` must match `baseUrl` or `trustedOrigins` (`403` on mismatch).
4. Record denied attempts to the host audit log without echoing credential values.

## Two-PR Rollout Plan

- **PR 1 (`feat/sdk-plugin-ingress-auth`)**: Schema migration `0029_auth_machine_tokens.sql`, `@tsukaima/contracts` machine-token schemas & `auth.machineTokens` oRPC procedures, `@tsukaima/sdk` `PluginIngressRegistry` & `LocalIngressBridge`, `AuthService` Better Auth `bearer()` + `AuthMachineTokenService`, `PluginIngressService`, Elysia single-port HTTP/WS dispatchers, and full integration tests.
- **PR 2 (`feat/device-control-unified-ingress`)**: Migrate `@tsukaima-plugin/device-control` from standalone `Bun.serve` to `context.ingress` (`/ws/plugins/device-control/node` & `/api/plugins/device-control/health`), integrate one-click scoped machine-token management into the Device Control WebUI panel, and update `@tsukaima/device-node` defaults to connect directly to Tsukaima's main server port (`7420`).

## Acceptance Criteria

1. `bun run check` (`check:version`, `check:budget`, `lint`, `format:check`, `typecheck`, `test`) and `bun run check:secrets` pass with zero errors and zero legacy file-budget ceiling increases.
2. Scoped machine tokens (`ingress:device-control`) authenticate `/ws/plugins/device-control/node` on the main server port while being rejected (`401`/`403`) on `/rpc/admin/*` and on other plugins' ingress routes.
3. Stopping or disabling a plugin immediately closes active ingress WebSockets and unmounts its HTTP/WS subpaths.
