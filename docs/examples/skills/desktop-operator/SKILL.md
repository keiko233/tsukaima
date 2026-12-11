---
name: desktop-operator
description: Operate Linux, Windows, and macOS desktop windows safely using device_list, device_observe, device_act, device_watch, and Scoped Memory VFS shortcuts.
version: 1.0.0
tags:
  - device-control
  - desktop
  - gui-agent
allowed-tools:
  - device_list
  - device_observe
  - device_act
  - device_watch
  - mem_tree
  - mem_read
  - mem_patch
---

# Desktop OS Operator Playbook

## Workflow

1. **Discover & Verify Focus**:
   - Call `device_list` to confirm the desktop target ID (for example `linux:x11-0`), viewport resolution, and active window title.
   - Check `/shared/devices/desktop/` via `mem_tree` / `mem_read` for app-specific hotkeys or workflow notes before clicking blindly.
2. **Semantic `#ref` First, Normalized `[0, 1000]` Second**:
   - Call `device_observe({ includeUiTree: true, includeFrame: true })`.
   - When an interactive control appears in `UI hierarchy` (for example `[#4 push_button "Save"]`), pass `{ "kind": "pointer", "action": "click", "targetRef": "#4" }` to `device_act` instead of guessing raw coordinates.
   - Fall back to normalized `[0, 1000]` coordinates from the Set-of-Mark screenshot only for custom canvas/OpenGL widgets without accessibility nodes.
3. **Guarded Micro-Macros & Human-First Co-op**:
   - Batch predictable form interactions (`click` -> `type_text` -> `wait_ui` -> `assert_text`) in a single `device_act` call with `observeAfter: true` and `yieldOnHumanInput: true`.
   - If `device_act` returns `human_intervened` or `human_input_yield_active`, stop immediately and ask the user before resuming.
   - Never enter credentials, payment confirmations, or privilege escalation (`sudo` / `polkit`) prompts.
4. **Long-Running Waits**:
   - Never poll `device_observe` in a busy loop while waiting for builds, exports, or downloads. Register a zero-token watcher with `device_watch({ action: "add", condition: { kind: "text_match", pattern: "Completed" } })`.
