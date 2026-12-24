# Full-Stack 2026 Literature Hardening Specification

- Status: Implemented
- ADR: [ADR 0014](../adrs/0014-fullstack-agent-harness-and-security-hardening.md)
- Baseline: `v0.68.2` ([ADR 0013](../adrs/0013-tiered-episode-vfs-memory.md))

## 1. Boundary and Non-Goals

This specification translates 26 peer-reviewed 2025-2026 agent systems papers into six deterministic, modular subsystems across `@tsukaima/core`, `@tsukaima/server`, and `plugins/device-control`.

Hard architectural invariants preserved throughout:

1. **Single-file SQLite portability**: No external vector store, Neo4j graph service, or sidecar policy daemon is introduced; `domain.sqlite` WAL backup drills remain self-contained.
2. **Harness-First / Zero hardcoded replies**: All steering, budget discipline, persona anchoring, and group repair contracts operate via structured harness tags or pre-dispatch gates—never hardcoded assistant fallback text.
3. **4-Surface constructive isolation & file-budget discipline**: `chat`, `goal`, `workspace`, and `realtime` tool boundaries remain constructively isolated, and every new or modified module stays below `tools/ops/file-budget.ts` soft-warning thresholds (`domain-module <= 500` lines, `test <= 600` lines).

## 2. Pillar 1 — Tool Supersession, Active-Error Protection & Persona Contract Anchor

### Modules

- `packages/core/src/harness/tool-supersession.ts`
- `packages/core/src/harness/microcompact.ts`
- `packages/core/src/harness/persona-anchor.ts`
- `packages/core/src/harness/chat-host-compaction.ts`

### Behavior & Invariants

- **Canonical JSON Serialization (`canonicalizeToolArgsJson`)**: Sorts object keys recursively using `Object.create(null)` maps (preventing `__proto__` prototype mutation) with cycle detection, `MAX_CANONICAL_JSON_DEPTH = 24`, and `MAX_CANONICAL_JSON_NODES = 2_048`.
- **Target Supersession & Grace Window (`analyzeToolSupersession`)**:
  - `read` outputs are superseded by a later passing `read` or `write` in the same `toolFamily` targeting the same `targetKey`, maturing only after `graceToolRounds` (default `2`) subsequent tool-bearing assistant rounds.
  - `write` outputs are superseded by a later passing `write` to the same `(toolFamily, targetKey)`.
  - `exec` and `query` outputs are superseded only by a later passing call to the exact same `toolName` and `canonicalArgs`.
- **Active-Error Protection (`isFailedToolPayload` & `isArchivedToolOutputStub`)**:
  - Detects structured JSON failures (`ok: false`, `is_error: true`, non-zero `exitCode`, `error` string/object) and line-anchored stack traces without false-positiving on prose mentioning `"error"`.
  - Validates existing archived pointer stubs via full-string anchored `ARCHIVED_TOOL_STUB_RE` so untrusted payloads starting with `[Archived tool output (` followed by an error cannot spoof stub status.
  - Failed tool payloads remain protected from Stage B microcompaction until superseded by a passing invocation of the same tool and target.
- **KV-Cache Batch Commit Gate (`shouldCommitSupersessionBatch`)**: Commits mid-prefix supersession edits only on `token_pressure`, `cold_cache_ttl` (`>= 300,000ms`), or `high_water_chars` (`>= 1,600` matured chars).
- **Post-Compaction Persona & CSC Action-First Anchor (`buildPersonaContractAnchor`)**:
  - Produces a timestamp-free, XML-escaped `<persona-contract-anchor>` block.
  - Embedded inside the single head compaction summary/turn message in `executeThreeTierCompaction`, with `stripPersonaContractAnchor` stripping prior anchors before Stage A/B/C processing so zero consecutive `role: "user"` messages or summary re-ingestion occur.

## 3. Pillar 2 — Shared-Prefix Group Proactive Deference & Self-Repair Verifier

### Modules

- `apps/server/src/services/group-proactive-tokenizer.ts`
- `apps/server/src/services/group-proactive-deference.ts`
- `apps/server/src/services/conversation-gate.ts`

### Behavior & Invariants

- **Anti-Spoofing Shared Prefix (`buildSharedNumberedGroupContext`)**: Formats recent turns as `[S0]..[Sn]` with zero timestamps, stripping `[\[\]:]` from speaker labels and neutralizing embedded `[S\d+]` substrings to `(S#)` so untrusted group peers cannot forge turn boundaries. Both `buildBreakdownMonitorPrompt` and `buildSelfRepairCheckPrompt` share the exact byte-identical `shared.prefix`.
- **ProACT 8-Breakdown Taxonomy & Fixed-Point Tag Stripping**: Maps all 8 breakdown categories (`conflict`, `uncertainty`, `underspecified_plan`, `forgotten_constraint`, `goal_drift`, `discussion_loop`, `participation_imbalance`, `risky_commitment`) 1:1 to internal `RepairSkillContract`s. `stripRepairSkillDirectives` loops to a fixed point and strips nested, unclosed, or orphan `<repair_skill>` and `[REPAIR_SKILL:...]` tags.
- **Lexical Self-Repair Verifier (`verifyHumanSelfRepair`)**: Cancels candidate interventions when a subsequent human turn achieves `>= 0.60` mixed CJK-bigram + Latin content-token overlap, preserves every explicit numeric/version/code token in the claim, and is neither an interrogative question nor an uncertainty disclaimer.
- **Stateful Deference Ledger (`GroupProactiveDeferenceLedger`)**: Immediate bypass when `explicitlyAddressed === true`; otherwise enforces `tau = 2` persistence turns, `cooldownTurns = 6` (tolerant to `turnIndex` reseed), `>= 0.50` near-duplicate suppression, topic-shift and `maxClaimAgeTurns = 64` expiry, and `256`-conversation LRU bounds. Wired into `ConversationGateService.evaluateProactiveDeference`.

## 4. Pillar 3 — BATS Goal Budget Tracker, Deterministic LIFO Saga & `τ²-Bench` `pass^k`

### Modules

- `apps/server/src/services/goals/goal-budget-and-saga.ts`
- `apps/server/src/services/goals/goal-notebook-prompt.ts`

### Behavior & Invariants

- **Budget Regimes (`evaluateGoalBudget`, `formatGoalBudgetTrackerTag`)**: Computes `minRemainingRatio` across actions, model turns, wall time, optional tokens, and optional USD cost, classifying into `abundant (> 0.60)`, `balanced (0.25..0.60]`, `conserving (0..0.25]`, or `terminal (0)` and rendering a deterministic `<goal-budget-tracker>` block via `goalBudgetPromptLines`.
- **Deterministic LIFO Saga (`GoalCompensationRegistry`, `GoalCompensationStack`)**: Unwinds recorded tool compensations strictly in reverse (`LIFO`) order with idempotency-key deduplication, flagging `requiresOperatorAttention: true` whenever an irreversible step is skipped or a compensator throws—never invoking an LLM to improvise rollback commands.
- **Overflow-Free Combinatorial `pass^k` (`computeDualControlPassAtK`)**: Evaluates $\prod_{i=0}^{k-1} \frac{c - i}{n - i}$ so large trial counts (`n >= 1,100`) never overflow IEEE-754 binomial intermediates.

## 5. Pillar 4 — Realtime Fast/Slow Coordinator, CommitJIT Guard & Decomposed Grounding

### Modules

- `apps/server/src/services/realtime/duplex-fast-slow-coordinator.ts`
- `apps/server/src/services/realtime/commit-jit-guard.ts`
- `apps/server/src/services/realtime/stale-call-gate.ts`
- `plugins/device-control/src/decomposed-grounding.ts`

### Behavior & Invariants

- **Backchannel-Immune Barge-In & Fast/Slow Fences (`DuplexFastSlowCoordinator`)**: Short (`<= 600ms`) CJK/English acknowledgments emit `<|wait|>` without aborting running `<|delegate|>` tasks; urgent stop/correction directives or sustained speech (`> 600ms`) emit `<|listen|>`, advance `(turnFenceId, speechEpoch)`, and abort running slow tasks. Enforces `<= 4,500ms` slow-task deadline, aborts running `AbortController`s on LRU eviction, and tracks SALMONN-duo `-0.2` redundant-delegation penalties.
- **Fail-Closed CommitJIT Guard (`evaluateCommitJitDeviceGuard`)**:
  - Level 1 aborts (`allowAutonomousRetry: false`) on foreground `appId` / `windowId` / `packageName` mismatch (including when a previously observed `packageName` or `targetElementId` vanishes at actuation time) or `overlayPresent` / `occluded`.
  - Level 2 `Dim-the-Chrome` weights outer chrome at `0.2x` vs target ROI `1.0x` (using center-containment + cell-rectangle intersection so tiny buttons between cell centers are covered, and failing closed on malformed/inverted `targetBbox10k` or non-finite samples). Optional `commitJit` input in `evaluateStaleCallGate` releases the target lease immediately on failure.
  - Level 3 stamps `STATE_READBACK_VERIFIED` vs `VISUAL_ONLY` receipts.
- **High-Res Decomposed Grounding (`planDecomposedGroundingTiles`, `adjudicateTileCandidates`)**: Skips tiling below `1,600px`; partitions `>= 1,600px` into `2x2` and `>= 3,200px` into `3x2` tiles with `15%` overlap, filters non-finite coordinates, and merges cross-tile overlap predictions with `+0.12` consensus boost.

## 6. Pillar 5 — Symbolic Privilege Proxy & Pre-Persistence Memory Quarantine

### Modules

- `apps/server/src/services/security/symbolic-privilege-proxy.ts`
- `apps/server/src/services/security/memory-taint-quarantine.ts`

### Behavior & Invariants

- **Information-Flow Lattice (`InformationFlowTracker`)**: Tracks monotonic session integrity (`trusted_owner > verified_system > untrusted_peer > untrusted_media_ocr_audio > untrusted_external`) and `ConfidentialityLabel` reader-set intersections; multimodal `media_ocr` and `audio_transcript` carriers automatically clamp integrity to `untrusted_media_ocr_audio`.
- **Sub-Millisecond Dynamic Narrowing (`SymbolicPrivilegeProxy`)**: Pre-compiles `matchesRegex` AST nodes (stripping stateful `g`/`y` flags and failing closed above `MAX_POLICY_REGEX_INPUT_CHARS = 4_096`), blocks `__proto__`/`constructor`/`prototype` dot-paths, and narrows outbound egress, cross-chat forwarding, and admin/prompt/device mutation only when untrusted taint and sensitive reads coexist without `ownerAuthorized`.
- **Memory Promotion Quarantine (`evaluateMemoryPromotionQuarantine`)**: Normalizes paths via `posix.normalize`, hard-quarantines untrusted writes to `global`/`user`/`persona` scopes, protected roots (`/procedural`, `/policy`, `/system`, `/profile`, `/projects/*/procedural`), `..` traversal paths, directive kinds, or `pinned: true`, and scores bilingual English + Chinese MINJA/MemoryGraft/exfiltration patterns.

## 7. Pillar 6 — Procedural Distillation, FadeMem Decay & In-RAM CSR PPR Recall

### Modules

- `apps/server/src/services/memory/procedural-and-fademem.ts`
- `apps/server/src/services/goals/post-goal-consolidator.ts`
- `apps/server/src/services/memory/ppr-associative-index.ts`
- `apps/server/src/services/memory/recall-engine.ts`

### Behavior & Invariants

- **Contrastive Procedural Distiller (`distillProceduralStrategyCard`)**: Distills completed admin Goals into winning strategies and deterministic failed Goals (filtering transient timeouts/429/5xx via SKILL-KD rules) into pitfall guardrails under valid chroot paths `/projects/<ownerId>/procedural/<slug>.md`, preserving Unicode CJK titles via `sanitizeSlugSegment`, gating through `evaluateMemoryPromotionQuarantine`, decoupling `:procedural` revision idempotency in `PostGoalConsolidator`, and capping retrieval via `selectTopProceduralStrategies` (`k <= 3`).
- **FadeMem, Soft Supersession, Sleep-Time & SwitchMem**: Models SML (`5.02d`) vs LML (`11.25d`) retention with pinned/directive exemption, 4-way soft supersession (`hardDelete: false`), `predictedQueryReuse >= 2` Sleep-time amortization gating, and SwitchMem single-modality (`text_only` | `image_only`) selection.
- **In-RAM CSR Personalized PageRank (`PprAssociativeIndex`)**: Builds hub-damped (`1 / sqrt(deg(u) * deg(v))`) bipartite phrase-passage CSR graphs cached in a 16-entry LRU (`getCachedPprAssociativeIndex`), conserves dangling-node mass during 4-step power iteration (`< 2ms`), supports incremental label propagation (`propagateMemoryCommunities`), and contributes a non-diluting additive RRF bonus in `recallMemories`.

## 8. Acceptance Criteria & Verification Suites

- `packages/core/src/harness/tool-supersession-and-anchor.test.ts` & `microcompact.test.ts`
- `apps/server/tests/goal-budget-and-saga.test.ts`
- `apps/server/tests/group-proactive-deference.test.ts`
- `apps/server/tests/duplex-fast-slow-and-commitjit.test.ts` & `plugins/device-control/src/decomposed-grounding.test.ts`
- `apps/server/tests/security-privilege-and-quarantine.test.ts`
- `apps/server/tests/memory-ppr-procedural-fademem.test.ts`
- All repository gates (`tsc --noEmit`, `oxlint`, `oxfmt --check`, `tools/ops/file-budget.ts` with `0` new soft warnings, `tools/ops/secret-scan.ts`) pass cleanly.
