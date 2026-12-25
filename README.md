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

> [!IMPORTANT]
> **Literature-Grounded Architecture**: Major agent, memory, social-gating, multimodal actuation, and security subsystems in `tsukaima` are grounded in peer-reviewed research rather than ad-hoc prompt heuristics. Future architectural designs should follow [Literature-Grounded Design Guidelines](docs/architecture/literature-grounded-design.md) ([ADR 0013](docs/adrs/0013-tiered-episode-vfs-memory.md), [ADR 0014](docs/adrs/0014-fullstack-agent-harness-and-security-hardening.md), [ADR 0015](docs/adrs/0015-fullstack-build-startup-and-runtime-performance.md)).

### Context Engineering, Compaction & KV-Cache

- **Contexture** — _Context Engineering via Structured History Supersession_ ([arXiv:2611.26980](https://arxiv.org/html/2611.26980v1)): 2-round grace-window read/write/exec tool-output supersession (`packages/core/src/harness/tool-supersession.ts`).
- **The Complexity Trap** — _Simple Observation Masking Is as Efficient as LLM Summarization in Agentic SE_ ([arXiv:2508.21433](https://arxiv.org/html/2508.21433v1)): zero-LLM Stage-B pointer microcompaction with active-error protection (`packages/core/src/harness/microcompact.ts`).
- **Building Manus** ([Manus Engineering, 2025](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)) & **Advanced Tool Use** ([Anthropic Research, 2025](https://www.anthropic.com/research/advanced-tool-use)): deterministic recursive JSON key canonicalization, KV-cache batch commit gating, reversible L2 episode pointers, and lazy `tool_search` catalog loading.

### Tiered Memory, Associative Recall & Procedural Evolution

- **HippoRAG 2** — _From RAG to Memory: Non-Parametric Continual Learning for Large Language Models_ ([arXiv:2502.14802](https://arxiv.org/abs/2502.14802), ICML 2025) & **Zep** — _A Temporal Knowledge Graph Architecture for Agent Memory_ ([arXiv:2501.13956](https://arxiv.org/abs/2501.13956)): bi-temporal Scoped VFS (`valid_from` / `valid_until`), in-RAM CSR bipartite phrase-passage Personalized PageRank, and incremental label propagation without external graph databases (`apps/server/src/services/memory/ppr-associative-index.ts`).
- **ReasoningBank** — _Scaling Agent Self-Evolving with Reasoning Memory_ ([arXiv:2509.25140](https://arxiv.org/abs/2509.25140), ICLR 2026), **SKILL-KD** ([arXiv:2607.28048](https://arxiv.org/html/2607.28048v1)), **`Mem^p`** ([arXiv:2508.06433](https://arxiv.org/html/2508.06433v4)), and **Sleep-time Compute** ([arXiv:2504.13171](https://arxiv.org/abs/2504.13171)): contrastive winning-strategy and deterministic pitfall distillation (`k <= 3` cap) plus reuse-amortized consolidation (`apps/server/src/services/memory/procedural-and-fademem.ts`, `post-goal-consolidator.ts`).
- **FadeMem** — _Biologically-Inspired Forgetting for Efficient Agent Memory_ ([arXiv:2601.18642](https://arxiv.org/abs/2601.18642)), **RD-Forget** ([arXiv:2609.10263](https://arxiv.org/html/2609.10263)), and **SwitchMem** ([arXiv:2610.17928](https://arxiv.org/abs/2610.17928)): SML/LML Ebbinghaus retention with pinned-directive decay immunity, 4-way soft supersession, and single-modality VLM episodic selection.

### Multi-Party IM Social Deference & Persona Consistency

- **ProACT** — _Proactive Group Alignment via Breakdown Detection and Repair Skills_ ([arXiv:2607.03730](https://arxiv.org/html/2607.03730v1)), **Jarvis** — _Just-in-Time Proactive Group Assistance with Shared-Prefix Deference_ ([arXiv:2610.07506](https://arxiv.org/html/2610.07506v1)), and **Read the Room** ([Yoo et al.](https://www.semanticscholar.org/paper/Read-the-Room%3A-Exploring-When-LLM-Agents-Should-in-Yoo/e334ef211b648d5bf5b356520d4b1cb4538036cf)): shared-prefix `[S0]..[Sn]` breakdown monitoring, 8 internal repair-skill contracts, `τ = 2` persistence / `ρ = 6` cooldown ledger, and lexical human self-repair verification (`apps/server/src/services/group-proactive-deference.ts`).
- **ContextEcho** — _Quantifying and Re-Anchoring Persona Drift Across Long Contexts_ ([arXiv:2605.24279](https://arxiv.org/html/2605.24279v1)) & **CSC Role-Play Tool Calling** ([arXiv:2509.00482](https://arxiv.org/html/2509.00482v1)): periodic and post-compaction `<persona-contract-anchor>` (`A-Anchor` + `Action-First` tool-call discipline, `packages/core/src/harness/persona-anchor.ts`).

### Long-Horizon Goal Budgeting, Saga Rollback & Dual-Control Evaluation

- **BATS** — _Budget-Aware Tool-Use Scaling_ ([arXiv:2511.17006](https://arxiv.org/abs/2511.17006), COLM 2026), **Robust Agent Compensation (RAC)** ([arXiv:2605.03409](https://arxiv.org/html/2605.03409v2)), and **`τ²-Bench`** — _Evaluating Conversational Agents in a Dual-Control Environment_ ([arXiv:2506.07982](https://arxiv.org/abs/2506.07982), ICLR 2026 Spotlight): `<goal-budget-tracker>` regimes, deterministic LIFO saga compensation stack, and unbiased combinatorial `pass^k` (`apps/server/src/services/goals/goal-budget-and-saga.ts`).

### Realtime Full-Duplex Co-Pilot & Anti-TOCTOU GUI Grounding

- **SALMONN-duo** ([arXiv:2609.34247](https://arxiv.org/abs/2609.34247)) & **LiveAct** ([arXiv:2612.32383](https://arxiv.org/abs/2612.32383)): `<= 600ms` backchannel-immune barge-in filtering and monotonic fast/slow turn-fence delegation (`apps/server/src/services/realtime/duplex-fast-slow-coordinator.ts`).
- **Zero-Permission Manipulation** ([arXiv:2601.12349](https://arxiv.org/html/2601.12349v1)), **CommitJIT** ([arXiv:2611.39728](https://arxiv.org/html/2611.39728v1)), and **UI-AGILE** ([arXiv:2507.22025](https://arxiv.org/html/2507.22025v1)): fail-closed pre-commit TOCTOU & `Dim-the-Chrome` ROI drift verification (`commit-jit-guard.ts`) and high-resolution overlapping sub-image grounding (`plugins/device-control/src/decomposed-grounding.ts`).

### Information-Flow Privilege Narrowing & Memory Poisoning Defense

- **Progent** — _Programmable Privilege Control for LLM Agents_ ([arXiv:2504.11703](https://arxiv.org/html/2504.11703v3)), **FIDES** ([arXiv:2505.23643](https://arxiv.org/abs/2505.23643)), **CaMeL** ([arXiv:2503.18813](https://arxiv.org/abs/2503.18813)), and **MMPIBench** ([arXiv:2609.09404](https://arxiv.org/html/2609.09404v1)): 5-level integrity lattice, OCR/audio taint clamping, and `< 1ms` symbolic egress/mutation narrowing (`apps/server/src/services/security/symbolic-privilege-proxy.ts`).
- **MINJA** ([arXiv:2503.03704](https://arxiv.org/abs/2503.03704)), **MemoryGraft** ([arXiv:2512.16962](https://arxiv.org/html/2512.16962v1)), and **MemSentry** ([arXiv:2609.08747](https://arxiv.org/html/2609.08747v1)): pre-persistence provenance invariants and bilingual lexical poisoning quarantine (`apps/server/src/services/security/memory-taint-quarantine.ts`).

### Build, Cold-Start & Systems Performance Engineering

- **SGLang / RadixAttention** ([arXiv:2312.07104](https://arxiv.org/html/2312.07104v2), NeurIPS 2024), **PagedAttention / vLLM** ([arXiv:2309.06180](https://arxiv.org/abs/2309.06180), SOSP 2023), **Local PageRank Push** ([Andersen, Chung & Lang, FOCS 2006](https://fanchung.ucsd.edu/wp/localpartition.pdf)), and **Approximate RAG Caching** ([arXiv:2503.05530](https://arxiv.org/html/2503.05530v3)): memoized canonical tool-argument sorting, coalesced ring-buffer stream persistence, bounded Float32 vector LRU, and fast-digest CSR PageRank ([Full-Stack Performance Spec](docs/specs/fullstack-performance-optimization.md)).
- **SOCK** ([Oakes et al., USENIX ATC 2018](https://www.usenix.org/conference/atc18/presentation/oakes)), **Stubbifier** ([Turcotte et al., IEEE/ACM ASE 2021](https://www.researchgate.net/publication/355698717_Stubbifier_Debloating_Dynamic_Server-Side_JavaScript_Applications)), and **Slacker** ([Harter et al., USENIX FAST 2016](https://www.usenix.org/conference/fast16/technical-sessions/presentation/harter)): lazy heavy dependency isolation, JSC bytecode compatibility, fine-grained `shiki/core` bundling, and WOFF2-only asset slimming.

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
