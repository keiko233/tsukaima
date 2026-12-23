<p align="center">
	<img src="apps/web/public/brand/tsukaima-wide.svg" alt="Tsukaima" width="420" />
</p>

# tsukaima

`tsukaima` is a self-hosted, bot-native agent runtime on Bun. It lives in IM chats, keeps durable
sessions and memory in SQLite, and is administered from its own WebUI. Long-running work and changes
to its own code run on separate, governed execution surfaces so ordinary chat never holds those
tools.

## Features

**Execution surfaces**

- **Chat**: private chats and groups with mentions, replies, stickers, media, and burst input;
  queue, steer, follow-up, and interrupt; scheduled and proactive messages.
- **Workspace**: repository work in governed task worktrees, with proposals, approvals, and
  graceful, resumable restarts.
- **Goal**: independent long-running tasks (device operation, waiting on builds, multi-step
  workflows) that do not block the chat that started them.
- **Realtime Co-Pilot**: live browser sessions with media, tools, and approval gates. See
  [realtime operations](docs/operations/realtime-copilot.md).

**Around them**

- Scoped cross-session memory, personas, and per-conversation social profiles.
- OpenAI, OpenAI-compatible, Anthropic, and Gemini providers, configured in the WebUI with model
  routing per role.
- QQ integration through NapCat (OneBot v11).
- Stickers, proactive messaging, media understanding, and image, video, and speech generation.
- Android and Linux device control, MCP servers, skills, and external agents over ACP, all
  delivered as plugins.
- A WebUI (English and Simplified Chinese) for chats, workspaces, goals, scheduled tasks, users,
  groups, requests, memories, plugins, settings, logs, and upgrades.

## Stack

| Area | Choice |
| --- | --- |
| Runtime, package manager, tests | Bun workspaces, strict TypeScript |
| Agent runtime | TanStack AI Harness ([ADR 0010](docs/adrs/0010-tanstack-ai-harness.md)) |
| Storage | SQLite with Drizzle ORM; migrations run at startup |
| API | Elysia and oRPC, with Zod contracts in `packages/contracts` |
| WebUI | React, Vite, TanStack Router/Query, ui-sdk, Tailwind CSS |
| Auth | Better Auth, single administrator |

## Development

```sh
bun install --frozen-lockfile
test -f apps/server/.env || cp .env.example apps/server/.env
```

Set `TSUKAIMA_ADMIN_USERNAME` and `TSUKAIMA_ADMIN_PASSWORD` in `apps/server/.env` before the first
start; without an administrator, admin access stays locked. The other variables are documented in
[`.env.example`](.env.example).

Run the server and the WebUI in two terminals:

```sh
bun run dev                              # server on http://127.0.0.1:7420
bun run --filter '@tsukaima/web' dev     # WebUI on http://127.0.0.1:7421
```

Before committing:

```sh
bun run check          # version, file budgets, lint, format, types, tests
bun run check:secrets  # when configuration or logs were touched
bun run test:e2e       # Playwright WebUI tests
```

The `.env` file is ignored by Git. Do not commit it or reuse its values in tests, fixtures, or
documentation. Coding conventions are in [AGENTS.md](AGENTS.md).

## Deployment

Releases publish multi-architecture (`linux/amd64`, `linux/arm64`) images to GHCR. There are two
ways to run and upgrade an installation:

- **Published image** (`TSUKAIMA_UPGRADE_MODE=image`): run upstream releases with
  [`ops/image/compose.yaml`](ops/image/compose.yaml); an optional updater sidecar applies upgrades
  from the WebUI. See [image upgrades](docs/operations/image-upgrades.md).
- **Source checkout** (`source`, the default): build from your own branch and upgrade inside the
  container, keeping local commits. See [deployment](docs/operations/deployment.md).

Network exposure is the operator's decision. See also the [runbook](docs/operations/runbook.md) and
[privacy rules](docs/operations/privacy.md).

## Repository layout

```text
apps/server      HTTP/RPC server, lifecycle wiring, conversation services
apps/web         WebUI
packages/        core, contracts, db, coding, sdk, plugin-registry, ui, cache, chaos, migration
plugins/         built-in plugins
tools/           operations scripts, DSH migration CLI, device agents
ops/             deployment scripts and image compose files
docs/            architecture, ADRs, specs, operations
```

## Scope

- One administrator per installation; not a multi-tenant bot host.
- The agent process gets no Docker socket access.
- Data migration is supported from DeepSeek Harness (DSH) only, not AstrBot. See
  [DSH migration](docs/migration/dsh.md).

## Documentation

Start with [docs/architecture/README.md](docs/architecture/README.md). Decisions are recorded in
[docs/adrs](docs/adrs), and releases in [CHANGELOG.md](CHANGELOG.md).
