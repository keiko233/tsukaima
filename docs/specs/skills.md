# Agent Skills spec

> See [`autonomous-skills.md`](./autonomous-skills.md) for the v2 Hermes-inspired autonomous
> invocation, targeted patching (`skill_patch`), harness distillation nudge, and usage telemetry
> specification.

## Outcome

The `skills` built-in plugin discovers Agent Skills from one or more configured folders, injects a
bounded, category-grouped catalog into model turns with proactive invocation guidance, and exposes:

- `load_skill` (canonical `skills.load`) loads `SKILL.md` by name, or lists available skills when
  called without a name (`silentBackground: true`).
- `read_skill_resource` (canonical `skills.read_resource`) reads one bundled text file inside a
  skill directory (`silentBackground: true`).
- `skill_install` (canonical `skills.install`) creates or updates a skill (with optional
  `category`) for authorized administrators (`silentBackground: true`).
- `skill_patch` (canonical `skills.patch`) applies a validated targeted find-and-replace patch to
  an existing skill's `SKILL.md` or bundled text resource (`silentBackground: true`).
- `skill_remove` (canonical `skills.remove`) and `skill_rescan` (canonical `skills.rescan`) for
  admin maintenance (`lazy: true`).

Skills are instructions, not executables. The loader never runs scripts, never installs
dependencies, and never grants a model unrestricted filesystem access.

## Plugin identity

`@tsukaima-plugin/skills`, plugin id `skills`, kind `builtin`. It declares `ui.panel`, `tools`, and
`audit.write`. It has no database migrations, no `storage` permission, no `fs.watch`, and no
per-conversation enable/disable in v1/v2.

## Configuration

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `paths` | string array | `[]` | Skill roots. Defaults to `<TSUKAIMA_DATA_DIR>/skills` when empty; `TSUKAIMA_SKILLS_PATHS` is the environment fallback and accepts the platform path delimiter and newlines. |
| `disabled` | string array | `[]` | Skill names that stay in the catalog but are not offered to models. |
| `scope` | `"admin" \| "everyone"` | `"admin"` | Default access scope for skills without a per-skill override. |
| `everyoneSkills` | string array | `[]` | Skill names usable by everyone even when the default scope is `"admin"`. |
| `adminSkills` | string array | `[]` | Skill names restricted to administrators even when the default scope is `"everyone"`. |
| `surfaces` | `("chat" \| "workspace")[]` | both | Execution surfaces that receive the catalog and the tools. |
| `allowResources` | boolean | `true` | Enables `read_skill_resource` and the resource sentence in the catalog. |
| `maxCatalogChars` | integer 500..8000 | `4000` | Maximum rendered catalog length. |
| `refreshIntervalSeconds` | integer 5..3600 | `30` | Background rescan interval for stale catalogs. |
| `autonomyMode` | `"proactive" \| "suggest" \| "manual"` | `"proactive"` | Controls autonomous skill authoring and patching guidance for authorized callers. |
| `autoNudgeToolCalls` | integer 3..30 | `5` | Minimum tool calls in a run before the harness injects a non-blocking skill distillation nudge. |

Missing or invalid values fall back to defaults; configuration errors never break plugin setup.

## Folder layout

```text
<skills-root>/
  pdf-forms/
    SKILL.md
    templates/
      basic.txt
  devops/
    release-notes/
      SKILL.md
```

`SKILL.md` starts with YAML frontmatter:

```markdown
---
name: pdf-forms
description: Fill and validate PDF forms.
license: MIT
compatibility: any
metadata:
  owner: synthetic
allowed-tools: read_file write_file
---
# Instructions
```

The directory name is the canonical skill name unless the document name differs, which emits a
warning and loads under the document name. Both flat `<root>/<skill>/SKILL.md` and Hermes-style
categorized `<root>/<category>/<skill>/SKILL.md` layouts (up to depth 4) are supported; hidden
directories, `node_modules`, duplicates after the first occurrence, and catalogs beyond 200 skills
are skipped with diagnostics.

## Security model

- Every requested resource path must be relative, contain no `..` or hidden segment, and stay
  inside the skill's real directory after `realpath`.
- Symlinked skill directories that escape their configured root are rejected.
- `SKILL.md` is capped at 256 KiB; bundled resources are capped at 64 KiB; both must be valid
  UTF-8 without NUL bytes.
- The model-facing location is always `skill://<name>/SKILL.md`. Absolute paths are never shown
  to the model, written to diagnostics, or written to logs.
- Resource denials are audited as `skills.resource.denied`. An `absolute_path` denial omits the
  requested path from the audit payload.
- Admin management tools (`skill_install`, `skill_patch`, `skill_remove`, `skill_rescan`) enforce
  a fail-closed `isAdminSkillCaller` gate and audit every execution and denial under
  `skills.admin-tool`.

## Turn context

The catalog is rendered in the `skills` section (exempt from the general turn budget and
hard-capped at 8000 characters). Entries are grouped by category, prefixed with an active
scan-and-load invocation preamble, and followed by mode-aware autonomous authoring/patching
guidance for authorized callers when `autonomyMode !== "manual"`.

A synthetic local layout for tests and documentation is `/synthetic/skills`.
