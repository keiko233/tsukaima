# Literature Wave-2 Hardening Specification (v0.70+)

- **ADR**: [ADR 0016](../adrs/0016-literature-wave2-mcp-security-budget-and-persona-hardening.md)
- **Date**: 2026-12-25
- **Scope**: `@tsukaima/core`, `@tsukaima/server`, `plugins/mcp`
- **Invariants**: Single-file `domain.sqlite` WAL portability, zero hardcoded assistant fallback replies, zero new `tools/ops/file-budget.ts` warnings, deterministic `bun test` coverage with synthetic fixtures.

## 1. Multi-Principal Group ACL & MCP Supply-Chain Guard

- **Literature Basis**: _Muses-Bench_ (`arXiv:2604.08567`), _ETDI_ (`arXiv:2506.01333`), _MCP-Guard_ (`arXiv:2508.10991`).
- **Modules**:
  - `apps/server/src/services/security/multi-principal-acl.ts`: Deterministic pre-prompt context filter enforcing per-principal visibility (`owner | admin | member | guest`) and group scope isolation before LLM prompt assembly, plus a refusal-leak detector for CI evals.
  - `plugins/mcp/src/security-guard.ts`: Canonical SHA-256 TOFU pinning over `{name, description, inputSchema}` on every MCP `tools/list` refresh (quarantining silent rug-pull drift until explicit re-approval), paired with `< 2ms` Stage I syntactic sieve detecting SQLi, shell injection, sensitive paths (`.ssh/`, `.env`, `/etc/passwd`), hidden prompt tags (`<IMPORTANT>`), and JSON-RPC shadow hijack patterns.

## 2. Budget Meter & Monotonic Loop Guard

- **Literature Basis**: _MeterRouter_ (`arXiv:2611.34327`), _IAL-Scan_ (`arXiv:2607.01641`).
- **Module**: `packages/core/src/harness/budget-meter-and-loop-guard.ts`.
- **Invariants**:
  - Track remaining monetary budget `b_{i+1} = b_i - C_i` from actual billed usage; prune unaffordable model tiers prior to dispatch; compute downstream-aware hard completion cap `q_i = floor((b_i - rho_i - R_i) / mu_i)`.
  - Enforce a monotonically decreasing outer execution envelope (`maxTurns`, `maxToolCalls`, `maxCostUsd`, `deadlineMs`) propagated into child subagents/retries, plus rolling semantic loop-fingerprint detection (`repeatLimit`).

## 3. Parallel Block Compaction, Constraint Ledger & Context-Folding

- **Literature Basis**: _Parallel Context Compaction_ (`arXiv:2605.23296`), _LLMs Get Lost in Multi-Turn Conversation_ (`arXiv:2505.06120`), _Context-Folding_ (`arXiv:2510.11967`, ICML 2026).
- **Module**: `packages/core/src/harness/parallel-block-compaction.ts`.
- **Invariants**:
  - Partition older transcript messages into fixed-size blocks while keeping the newest `preserveRecentCount` turns verbatim; summarize uncached blocks concurrently via `Promise.all` and cache immutable `(startId, endId)` summaries to preserve prefix KV-caches.
  - Maintain a `MultiTurnConstraintLedger` (`add`, `supersede`, `renderSingleTurnSpec`, `detectDerailmentReset`) and a `ContextFolding` subtask envelope carrying deterministic `evidenceRefs` and `preservedIds`.

## 4. MCP-Zero Active Tool Router & ACE/Selm Lifecycle

- **Literature Basis**: _MCP-Zero_ (`arXiv:2506.01056`), _ACE_ (`arXiv:2510.04618`, ICLR 2026), _Selm_ (`arXiv:2610.24630`).
- **Modules**:
  - `apps/server/src/services/mcp-zero-router.ts`: Permanently binds a small core toolset (`alwaysBound`) while routing long-tail MCP tools via two-stage cosine similarity (Stage 1 server filtering -> Stage 2 tool ranking) over `Float32Array` embeddings.
  - `apps/server/src/services/memory/ace-playbook-and-selm.ts`: Itemized playbook store supporting `add | inc_helpful | inc_harmful | merge | prune` delta ops in deterministic insertion order, plus Selm confidence/utility scoring and TTL/API-version-hash `graveyard` blocking re-insertion of retired failing skills.

## 5. CORE Belief Revision, SYCON Critique, Jarvis Hand-Raise/Barge-In & PrecogUI Pool

- **Literature Basis**: _CORE_ (Findings of EMNLP 2026, `arXiv:2609.12373`), _SYCON Bench_ (Findings of EMNLP 2025, `arXiv:2505.23840`), _Jarvis_ (`arXiv:2610.07506`), _PrecogUI_ (`arXiv:2609.36923`).
- **Modules**:
  - `apps/server/src/services/memory/core-belief-revision.ts`: Pure-TS slot-factorized posterior `b_t^k`, relevance `r`, normalized entropy ambiguity `a`, Jensen-Shannon conflict `q`, gated KL update (`COMMIT` / `DEFER` / `IGNORE`), plus SYCON hidden third-person critique prompt builder and `ToF`/`NoF` evaluator.
  - `apps/server/src/services/realtime/barge-in-and-precog-ui.ts`: `60s` TTL `HandRaiseQueue`, duration-tiered voice barge-in recovery (`< 2s` replay, `2–5s` resume truncated sentence, `> 5s` discard), and PrecogUI symbolic `(type, bbox)` IoU Dice layout experience pool with exponential staleness decay and temporary taboo list `F_t`.

## 6. MAST 14-Mode & Who&When Trajectory Attribution

- **Literature Basis**: _Who&When_ (`arXiv:2505.00212`, ICML 2025), _MAST_ (`arXiv:2503.13657`).
- **Module**: `packages/core/src/harness/trajectory-attribution.ts`.
- **Invariants**:
  - Append-only structured step recorder distinguishing `infra_fault` (rate-limit, timeout, provider content filter) from `agent_action` and `tool_call`.
  - Deterministic step-assertion runner for CI gates alongside MAST 14-mode failure taxonomy labeling for offline triage.
