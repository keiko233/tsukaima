# Autonomous Skills Specification (v2)

## 1. Background & Problem Statement

In `v0.61.0`, Tsukaima's built-in `skills` plugin (`@tsukaima-plugin/skills`) already supports
Hermes-compatible `SKILL.md` frontmatter, nested `<root>/<category>/<skill>/SKILL.md` discovery,
progressive resource reads (`load_skill` / `read_skill_resource`), and admin-gated management tools
(`skill_install` / `skill_remove` / `skill_rescan`).

However, in practice, the agent almost never invokes or creates skills unless the user issues an
explicit, high-intent instruction. Four concrete bottlenecks in the current codebase cause this:

1. **Passive Invocation Guidance**:
   - `plugins/skills/src/catalog.ts` uses a weak prompt (*"When a request clearly matches a skill's
     description, call load_skill..."*) and omits the entire `skills` turn-context block when zero
     skills exist.
   - `apps/server/src/services/prompt-defaults.ts` warns the model *"do not treat dormant tools,
     skills, or recalled info as tasks to bring up"*, which suppresses proactive `load_skill` calls
     even when a task matches a skill.
   - `load_skill` and `read_skill_resource` do not set `silentBackground: true`, allowing narration
     preambles when the model silently inspects procedural instructions.
2. **Authoring Locked Behind Lazy Discovery & Confirmation Gates**:
   - `skill_install` is registered with `lazy: true` (`ADMIN_POLICY`), hiding it behind
     `tool_search` unless the model explicitly searches for it.
   - `apps/server/src/services/context/admin-and-policy.ts` instructs the model to *"Only load a
     tool with tool_search when the conversation asks for it, and confirm destructive intent before
     ... installing skills"*, explicitly blocking autonomous skill creation.
   - Only full-file `skill_install` exists; there is no targeted `skill_patch` tool for lightweight,
     safe refinement of an existing skill when a pitfall or outdated command is discovered.
3. **No Autonomous Distillation / Self-Improvement Loop**:
   - Unlike **Hermes Agent** (`NousResearch/hermes-agent`), Tsukaima has no runtime signal that
     detects when a run just solved a non-trivial multi-step workflow (e.g. `>= 5` tool calls,
     error recovery, or a snag while following a loaded skill) and nudges the model to distill or
     patch a reusable procedure.
4. **No Usage Telemetry or Runtime Epoch Propagation**:
   - There is no usage/staleness tracking (`loadCount`, `patchCount`, `lastUsedAtMs`, 30-day
     staleness), and `apps/server/src/lifecycle/conversation-host-factory.ts` does not yet populate
     `skillDigests` in `computeRuntimeCapabilitySnapshot`, even though `chat-host-runtime-epoch.ts`
     already supports diffing added/updated/removed skills.

## 2. Reference Architecture: Hermes Agent vs. Tsukaima

| Capability | Hermes Agent (`NousResearch/hermes-agent`) | Tsukaima v2 Design |
| --- | --- | --- |
| **Level-0 Index & Invocation** | Active preamble (*"scan skills, err on the side of loading"*) + category-grouped `<available_skills>` | Upgraded `SkillCatalog.renderTurnContext` with active scan-first preamble, category grouping, and `silentBackground: true` read tools |
| **Targeted Patching** | `skill_manage(action="patch")` find-and-replace preferred over full overwrite | New `skill_patch` (`skills.patch`) tool with atomic in-memory frontmatter & containment validation before write |
| **Categorized Creation** | `~/.hermes/skills/<category>/<name>/SKILL.md` | Optional `category` parameter on `skill_install` (validated kebab-case segments, depth <= 2) |
| **Autonomy Control** | `write_approval` / self-improvement mode | Configurable `autonomyMode`: `"proactive"` (default) \| `"suggest"` \| `"manual"`, plus `autoNudgeToolCalls` (`3..30`, default `5`) |
| **Complexity Trigger** | Nudge / review after `>= 5` tool calls, error recovery, or loaded-skill pitfall | Non-blocking `<harness-guard kind="skill-distillation-nudge">` in `evaluateChatStepGuard` (at most once per run, zero extra LLM calls when unneeded, zero hardcoded replies) |
| **Usage & Staleness** | Usage counts + 30-day staleness signals | `SkillUsageStore` persisted as `<primary-root>/.tsukaima-skill-usage.json` (hidden dotfile ignored by discovery), surfaced in `SkillsSnapshot` and WebUI |
| **Session Awareness** | Prompt cache stability | `skillDigests` wired into `getRuntimeCapabilitySnapshot` so existing sessions detect newly created/patched skills via runtime epoch delta |

## 3. Detailed Design

### 3.1 Contracts (`packages/contracts/src/skills.ts`)

- Add `SKILL_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1_000` (30 days) and
  `DEFAULT_SKILL_NUDGE_TOOL_CALLS = 5`.
- Add `skillAutonomyModeSchema = z.enum(["proactive", "suggest", "manual"])`.
- Add `skillUsageSchema`:
  ```ts
  {
    authoredBy?: "user" | "agent",
    lastPatchedAtMs?: number,
    lastUsedAtMs?: number,
    loadCount: number,
    patchCount: number,
    stale: boolean,
  }
  ```
- Extend `skillSummarySchema` with optional `category?: string` and `usage?: SkillUsage`.

### 3.2 Plugin Configuration (`plugins/skills/src/config.ts`, `manifest.ts`, `tsukaima.plugin.json`)

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `autonomyMode` | `"proactive" \| "suggest" \| "manual"` | `"proactive"` | Controls autonomous skill authoring/patching for authorized callers. |
| `autoNudgeToolCalls` | integer `3..30` | `5` | Minimum tool-call count before the harness injects a non-blocking distillation nudge. |

### 3.3 Proactive Invocation & Category-Grouped Turn Context (`plugins/skills/src/catalog.ts`)

- **Invocation Preamble**: When `enabled.length > 0`, instruct the model to scan
  `<available_skills>` before acting and err on the side of calling `load_skill(name)` whenever a
  skill matches or is partially relevant, even if general tools could solve the task.
- **Category Grouping**: Render `<available_skills>` grouped by `category` (uncategorized skills
  first, then sorted categories) while preserving the strict `maxCatalogChars` budget and
  truncation note.
- **Autonomy Guidance**: For authorized callers (`isAdmin === true`):
  - When `autonomyMode === "proactive"`: instruct the model to autonomously patch loaded skills
    via `skill_patch` when missing steps, outdated commands, or pitfalls are found, and to distill
    reusable multi-step workflows (`>= autoNudgeToolCalls` tool calls or non-obvious workarounds)
    via `skill_install` without waiting for explicit permission. Explicitly distinguish procedural
    skills (reusable workflows) from memory (facts/preferences) and forbid saving secrets,
    one-off answers, or casual banter.
  - When `autonomyMode === "suggest"`: instruct the model to propose creating/patching a skill and
    apply it upon confirmation.
  - When `autonomyMode === "manual"`: omit autonomous authoring guidance.
- **Bootstrap When Empty**: When `enabled.length === 0`, if `isAdmin === true` and
  `autonomyMode !== "manual"`, still render the compact authoring guidance block so the agent can
  bootstrap its first reusable skills from scratch.

### 3.4 Authoring, Targeted Patching & Usage Telemetry (`plugins/skills/src/`)

To respect the 700-line file budget (`AGENTS.md`), `plugins/skills/src/tools.ts` is decomposed:

- `plugins/skills/src/skill-authoring.ts`:
  - `validateCategory(raw)`: accepts optional slash-separated lowercase kebab-case category
    (max depth 2, no traversal or hidden segments).
  - `installSkill(...)`: supports optional `category` (writes to
    `<root>/<category>/<name>/SKILL.md` or `<root>/<name>/SKILL.md`), validates frontmatter,
    name match, byte limits, and bundled file containment before writing.
  - `patchSkill(...)`: targeted find-and-replace on `SKILL.md` (default) or a relative bundled
    text file. Rejects `old_string_not_found`, `old_string_not_unique` (unless `replaceAll: true`),
    `no_change`, symlink/traversal paths, and any `SKILL.md` edit whose resulting document fails
    `parseSkillDocument` / `validateSkillFields` / name-match / byte-limit checks **before**
    writing to disk.
  - `removeSkill(...)`: preserves existing fail-closed containment checks.
- `plugins/skills/src/usage-store.ts`:
  - Tracks per-skill `loadCount`, `patchCount`, `lastUsedAtMs`, `lastPatchedAtMs`, and `authoredBy`.
  - Persists to `<primary-root>/.tsukaima-skill-usage.json` using atomic temp-file rename; errors
    are swallowed and logged at debug level so read-only roots never break tool execution.
  - Marks a skill `stale: true` when `authoredBy === "agent"` (or previously used) and idle for
    more than `SKILL_STALE_AFTER_MS` (30 days).
- `plugins/skills/src/tools.ts`:
  - `load_skill` and `read_skill_resource`: `lazy: false`, `silentBackground: true`.
  - `skill_install` and `skill_patch`: `lazy: false`, `silentBackground: true` (still strictly
    gated at runtime by `isAdminSkillCaller` + audit logging).
  - `skill_remove` and `skill_rescan`: remain `lazy: true` (destructive / maintenance).

### 3.5 Harness-Level Autonomous Skill Distillation Nudge (`packages/core/src/harness/`)

- Extend `RunTrackState` (`run-track-state.ts`) with:
  - `loadedSkillNames: Set<string>`
  - `skillMutated: boolean`
  - `skillNudgeInjected: boolean`
  - `toolErrorCount: number`
- Extend `recordRunToolGuardStep(run, toolName, meta?)` (`chat-host-step-guard.ts`):
  - Track `load_skill` / `skills.load` invocations (capturing `skillName` when provided).
  - Track `skill_install` / `skill_patch` / `skills.install` / `skills.patch` (`skillMutated = true`).
  - Track tool errors (`meta?.isError === true` -> `toolErrorCount += 1`).
- Extend `evaluateChatStepGuard` (`chat-host-step-guard.ts`):
  - Add `"skill-distillation-nudge"` to `ChatStepGuardKind`.
  - Evaluated for `chat` and `workspace` surfaces **after** higher-priority step-budget and
    device-handoff guards, only when:
    1. `!run.skillMutated && !run.skillNudgeInjected`,
    2. `input.tools` includes `skill_install` or `skill_patch`, and
    3. Either `run.totalToolCalls >= skillNudgeThreshold` (default `5`) **or**
       `(run.loadedSkillNames.size > 0 && run.toolErrorCount >= 1)`.
  - Marks `run.skillNudgeInjected = true` and injects a concise, non-blocking
    `<harness-guard kind="skill-distillation-nudge">` ephemeral message without disabling any
    tools.
  - If `loadedSkillNames` is non-empty, prioritizes patching the loaded skill with `skill_patch`;
    otherwise asks the model to judge whether the solved workflow is reusable enough for
    `skill_install`, or ignore silently if one-off.

### 3.6 Server Alignment (`apps/server/src/`)

- `apps/server/src/services/context/admin-and-policy.ts`:
  - Add `skill_patch` to `ADMIN_BASE_TOOL_NAMES`.
  - Clarify that confirmation is required for destructive/external actions (shell commands,
    arbitrary host file writes, external MCP server installs, `skill_remove`), while autonomous
    procedural skill authoring/patching (`skill_install`, `skill_patch`) follows the active Skills
    guidance.
- `apps/server/src/services/prompt-defaults.ts`:
  - Refine `<turn-context>` rule so it does not discourage loading relevant skills when a task
    matches.
- `apps/server/src/lifecycle/conversation-host-factory.ts`:
  - Populate `skillDigests` in `getRuntimeCapabilitySnapshot` from `skills.snapshot` (enabled
    skills mapped to `fingerprint`) so autonomous skill creation/patching surfaces cleanly in
    session runtime epoch deltas.

## 4. Security & Invariants

1. **Fail-Closed Admin Gate**: `skill_install`, `skill_patch`, `skill_remove`, and `skill_rescan`
   always enforce `isAdminSkillCaller(invocation)` at runtime and audit every denial (`skills.admin-tool`).
2. **Zero Path Leakage**: No absolute host path ever appears in model output, diagnostics, audit
   payloads, or logs.
3. **Atomic Pre-Write Validation**: `skill_patch` validates the patched `SKILL.md` frontmatter and
   containment before writing; invalid patches never leave corrupted files on disk.
4. **No Hardcoded User Replies**: The distillation nudge is purely an ephemeral harness cue to the
   model, never a hardcoded user-facing message.
5. **Bounded Context**: Turn-context catalog + autonomy guidance strictly obeys `maxCatalogChars`
   and `SKILLS_TURN_CONTEXT_MAX_CHARS` (8000).
