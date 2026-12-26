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

| Area                            | Choice                                                                  |
| ------------------------------- | ----------------------------------------------------------------------- |
| Runtime, package manager, tests | Bun workspaces, strict TypeScript                                       |
| Agent runtime                   | TanStack AI Harness ([ADR 0010](docs/adrs/0010-tanstack-ai-harness.md)) |
| Storage                         | SQLite with Drizzle ORM; migrations run at startup                      |
| API                             | Elysia and oRPC, with Zod contracts in `packages/contracts`             |
| WebUI                           | React, Vite, TanStack Router/Query, ui-sdk, Tailwind CSS                |
| Auth                            | Better Auth, single administrator                                       |

## Research & Academic References

Major subsystems in `tsukaima` are grounded in peer-reviewed research rather than ad-hoc prompt
heuristics. Core references by area:

- **Tiered Memory & Recall**: _HippoRAG 2_ ([arXiv:2502.14802](https://arxiv.org/abs/2502.14802)), _Zep_ ([arXiv:2501.13956](https://arxiv.org/abs/2501.13956)), _ReasoningBank_ ([arXiv:2509.25140](https://arxiv.org/abs/2509.25140)), _FadeMem_ ([arXiv:2601.18642](https://arxiv.org/abs/2601.18642)), and our L0/L1/L2 architecture ([ADR 0013](docs/adrs/0013-tiered-episode-vfs-memory.md)).
- **Context & KV-Cache**: _Contexture_ ([arXiv:2611.26980](https://arxiv.org/html/2611.26980v1)), _The Complexity Trap_ ([arXiv:2508.21433](https://arxiv.org/html/2508.21433v1)), _Building Manus_ ([Manus, 2025](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)), and _Advanced Tool Use_ ([Anthropic, 2025](https://www.anthropic.com/research/advanced-tool-use)).
- **Social Deference & Persona**: _ProACT_ ([arXiv:2607.03730](https://arxiv.org/html/2607.03730v1)), _Jarvis_ ([arXiv:2610.07506](https://arxiv.org/html/2610.07506v1)), and _ContextEcho_ ([arXiv:2605.24279](https://arxiv.org/html/2605.24279v1)).
- **Goals & Evaluation**: _BATS_ ([arXiv:2511.17006](https://arxiv.org/abs/2511.17006)), _RAC_ ([arXiv:2605.03409](https://arxiv.org/html/2605.03409v2)), and _`τ²-Bench`_ ([arXiv:2506.07982](https://arxiv.org/abs/2506.07982)).
- **Realtime & Computer Use**: _SALMONN-duo_ ([arXiv:2609.34247](https://arxiv.org/abs/2609.34247)), _CommitJIT_ ([arXiv:2611.39728](https://arxiv.org/html/2611.39728v1)), _UI-AGILE_ ([arXiv:2507.22025](https://arxiv.org/html/2507.22025v1)), and [Gemini Computer Use](https://aistudio.google.com/docs/computer-use).
- **Security**: _Progent_ ([arXiv:2504.11703](https://arxiv.org/html/2504.11703v3)), _FIDES_ ([arXiv:2505.23643](https://arxiv.org/abs/2505.23643)), _CaMeL_ ([arXiv:2503.18813](https://arxiv.org/abs/2503.18813)), _MINJA_ ([arXiv:2503.03704](https://arxiv.org/abs/2503.03704)), and _MemSentry_ ([arXiv:2609.08747](https://arxiv.org/html/2609.08747v1)).
- **Systems Performance**: _SGLang_ ([arXiv:2312.07104](https://arxiv.org/html/2312.07104v2)), _PagedAttention_ ([arXiv:2309.06180](https://arxiv.org/abs/2309.06180)), and _SOCK_ ([USENIX ATC 2018](https://www.usenix.org/conference/atc18/presentation/oakes)).

See [Literature-Grounded Design Guidelines](docs/architecture/literature-grounded-design.md) and
[docs/adrs](docs/adrs) for the complete paper list, adopted thresholds, and module mappings.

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

Start with [docs/architecture/README.md](docs/architecture/README.md) and
[docs/architecture/literature-grounded-design.md](docs/architecture/literature-grounded-design.md).
Decisions are recorded in [docs/adrs](docs/adrs), and releases in [CHANGELOG.md](CHANGELOG.md).
