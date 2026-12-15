---
name: android-operator
description: Operate Android phones, tablets, and emulators via ADB/scrcpy using device_a11y semantic queries/actions, uiautomator #ref trees, normalized touch/pinch gestures, CJK text injection, and Scoped Memory VFS.
version: 1.1.0
tags:
  - device-control
  - android
  - scrcpy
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

# Android Mobile Operator Playbook

## Workflow

1. **Inspect Connected Android Targets**:
   - Call `device_list` to locate `android:<serial>` targets, screen orientation (`width` x `height`), `captureBackend`, and current `packageName`.
   - Waydroid windows still require the `android:` target for Android content. The surrounding `linux:` target is only for KDE panels, window controls, and other native desktop surfaces; its pointer clicks do not provide Unity touchscreen input.
   - Use `system` step `{ "kind": "system", "action": "launch_app", "target": "<package.name>" }` to jump directly to a target app rather than swiping across home screens.
2. **Semantic `device_a11y` First, Vision `device_observe` Second**:
   - For standard native Android apps, call `device_a11y({ op: "query", interactiveOnly: true })` or `device_a11y({ op: "act", action: "click", query: "..." })` to inspect and operate `button`, `textbox`, `switch`, and `scroll_area` elements with zero screenshot latency.
   - Use `device_a11y({ op: "act", action: "set_text", role: "textbox", text: "..." })` to clear and populate CJK/Unicode text atomically, or `action: "scroll_forward"` to advance lists.
   - Call `device_observe` when visual layout context is needed or when operating custom OpenGL/Unity canvases without accessibility nodes; use `{ "kind": "touch", "action": "pinch", "scale": 0.6 }` for two-finger zoom gestures.
3. **Persist Learned Navigation**:
   - Record verified package names, `resourceId` selectors, and deep-link intents under `/shared/devices/android/` using `mem_patch` so future sessions skip UI exploration.
