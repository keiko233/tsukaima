---
name: game-operator
description: Play and co-pilot 2D tactical/strategy games (such as Arknights) and 3D real-time games by combining guarded micro-macros, zero-token edge watchers, local 15-30 Hz VLA autopilot, and Scoped Memory VFS playbooks.
version: 1.0.0
tags:
  - device-control
  - gaming
  - arknights
  - vla-autopilot
allowed-tools:
  - device_list
  - device_observe
  - device_act
  - device_watch
  - device_autopilot
  - mem_tree
  - mem_read
  - mem_grep
  - mem_patch
---

# Universal Game & Co-op PVE Operator Playbook

## Mode Routing by Game Genre

1. **Tactical / Strategy / Turn-Based Games (Mode A + Mode B — e.g., Arknights, Card RPGs)**:
   - For Android, Waydroid, or an emulator, always use its `android:` target and `kind: "touch"` steps. Never send Unity canvas input through the `linux:` desktop target: Wayland pointer clicks and Android touchscreen events are separate input channels.
   - Before entering a stage, inspect `/shared/games/<game>/` via `mem_tree` and `mem_read` for squad notes, tile maps, and operator deployment order.
   - **Bullet-Time / Pause-First Planning**: In real-time tactical games with pause-deploy mechanics (such as *Arknights*), trigger the pause/slow-time control first before running multimodal reasoning so cloud VLM latency never misses a wave.
   - Execute drag-and-directional deployments in one atomic `device_act` macro:
     1. `{ "kind": "touch", "action": "swipe", "x": cardX, "y": 920, "toX": tileX, "toY": tileY, "durationMs": 350 }` (deploy onto tile).
     2. `{ "kind": "touch", "action": "swipe", "x": tileX, "y": tileY, "toX": dirX, "toY": dirY, "durationMs": 220 }` (set facing direction).
   - Register edge watchers (`device_watch`) for DP/cost recovery, Boss spawn banners, low-HP ROI luma drops, or stage result screens (`text_match` / `roi_luma` / `frame_delta`) to assist the human player in Co-op PVE without burning VLM tokens every second.

2. **3D Real-Time Action & Exploration (Mode C — Local VLA Autopilot)**:
   - Never drive 15–30 Hz WASD locomotion or camera tracking over turn-by-turn cloud chat tools.
   - Delegate real-time subtasks to the edge node's local VLA model (`GameScaling-0.8B/2B` or `NitroGen` endpoint) via `device_autopilot({ action: "start", goal: "...", fps: 15, maxDurationMs: 20000, yieldOnHumanInput: true })`.
   - Use `device_autopilot({ action: "emergency_stop" })` immediately whenever the player requests manual control or a hazard occurs.

3. **Post-Run Episodic Reflection**:
   - After each match or PVE run, summarize failure points, timing adjustments, and confirmed normalized `[0, 1000]` anchors into `/shared/games/<game>/stages/<stage>.md` via `mem_patch`.
