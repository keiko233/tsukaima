---
name: desktop-operator
description: Operate Linux, Windows, and macOS desktop windows safely using device_a11y background AT-SPI2 actions, device_list, device_observe, device_act, device_watch, and Scoped Memory VFS shortcuts.
version: 1.1.0
tags:
  - device-control
  - desktop
  - gui-agent
  - accessibility
allowed-tools:
  - device_list
  - device_a11y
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
   - Call `device_list` to confirm the desktop target ID (for example `linux:x11-0` or `linux:gamescope-0`), viewport resolution, `inputBackend` (`libei+atspi2`, `xdotool+atspi2`), and active window title.
   - Check `/shared/devices/desktop/` via `mem_tree` / `mem_read` for app-specific hotkeys or workflow notes before clicking blindly.
2. **Cursor-Free `device_a11y` First, Normalized `[0, 1000]` Second**:
   - Prefer `device_a11y({ op: "query", interactiveOnly: true })` and `device_a11y({ op: "act", action: "click", query: "Save" })` (or `{ "kind": "a11y", "action": "set_text", ... }` inside `device_act`) for GTK, Qt, and Electron apps—on Linux, `AT-SPI2` dispatches semantic actions in the background **without seizing the user's physical mouse cursor**.
   - Call `device_observe({ includeUiTree: true, includeFrame: true })` and fall back to normalized `[0, 1000]` coordinates only for custom canvas/3D viewports without accessibility nodes.
3. **Guarded Micro-Macros & Human-First Co-op**:
   - Batch predictable form interactions (`a11y` / `pointer` -> `wait_ui` -> `assert_text`) in a single `device_act` call with `observeAfter: true` and `yieldOnHumanInput: true`.
   - If `device_act` returns `human_intervened` or `human_input_yield_active`, stop immediately and ask the user before resuming.
   - Never enter credentials, payment confirmations, or privilege escalation (`sudo` / `polkit`) prompts.
4. **Long-Running Waits**:
   - Never poll `device_observe` in a busy loop while waiting for builds, exports, or downloads. Register a zero-token watcher with `device_watch({ action: "add", condition: { kind: "text_match", pattern: "Completed" } })` or pixel-accurate `roi_luma` / `frame_delta`.
