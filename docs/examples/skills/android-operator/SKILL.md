---
name: android-operator
description: Operate Android phones, tablets, and emulators via ADB/scrcpy using uiautomator #ref trees, normalized touch gestures, CJK text injection, and Scoped Memory VFS.
version: 1.0.0
tags:
  - device-control
  - android
  - scrcpy
allowed-tools:
  - device_list
  - device_observe
  - device_act
  - device_watch
  - mem_tree
  - mem_read
  - mem_patch
---

# Android Mobile Operator Playbook

## Workflow

1. **Inspect Connected Android Targets**:
   - Call `device_list` to locate `android:<serial>` targets, screen orientation (`width` x `height`), and current `packageName`.
   - Use `system` step `{ "kind": "system", "action": "launch_app", "target": "<package.name>" }` to jump directly to a target app rather than swiping across home screens.
2. **Leverage `uiautomator` `#ref` Hierarchy**:
   - Call `device_observe` to obtain pruned `#1..#N` interactive nodes mapped from `uiautomator dump`.
   - Prefer `{ "kind": "touch", "action": "tap", "targetRef": "#N" }` for standard Android views (`button`, `textbox`, `switch`, `scroll_area`).
   - For scrolling lists, issue `{ "kind": "touch", "action": "swipe", "x": 500, "y": 780, "toX": 500, "toY": 240, "durationMs": 320 }`.
3. **Unicode & CJK Input**:
   - Focus the `textbox` `#ref` first, then send `{ "kind": "keyboard", "action": "type_text", "text": "..." }` in the same `device_act` batch; the edge driver automatically handles Unicode/CJK via `ADB_INPUT_B64` or clipboard paste.
4. **Persist Learned Navigation**:
   - Record verified package names and deep-link intents under `/shared/devices/android/` using `mem_patch` so future sessions skip UI exploration.
