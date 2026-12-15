---
name: game-operator
description: Play and co-pilot 2D tactical/strategy games (such as Arknights) and 3D real-time games inside a non-blocking Goal Session using guarded micro-macros, zero-token edge watchers, local 15-30 Hz action-policy loops, and Scoped Memory VFS playbooks.
version: 1.1.0
tags:
  - device-control
  - gaming
  - arknights
  - goal-session
  - action-policy
allowed-tools:
  - goal_start
  - goal_status
  - goal_send
  - goal_pause
  - goal_resume
  - goal_stop
  - device_list
  - device_observe
  - device_act
  - device_watch
  - device_policy
  - mem_tree
  - mem_read
  - mem_grep
  - mem_patch
---

# Universal Game & Co-op PVE Operator Playbook

## Execution Surface Rule

- **Never use Coding Workspace (`workspace_spawn`) to play games.** Always launch multi-round, long-running, or open-ended gameplay through `goal_start({ adapterKind: "device", targetId: "...", objective: "...", budget: { ... } })` so the parent chat remains non-blocking and responsive.
- Use direct `device_observe` / `device_act` in chat only for a single quick check or one-off button press.
- Inside a Goal Session, follow the operational loop: **clarify intent & budget -> read Memory VFS -> observe -> short act or local action-policy -> verify -> wait on watcher -> yield on human takeover -> record notes**.

## Mode Routing by Game Genre

1. **Tactical / Strategy / Turn-Based Games (Mode A + Mode B — e.g., Arknights, Card RPGs)**:
   - For Android, Waydroid, or an emulator, always use its `android:` target and `kind: "touch"` steps. Never send Unity canvas input through the `linux:` desktop target: Wayland pointer clicks and Android touchscreen events are separate input channels.
   - Before entering a stage, inspect `/shared/games/<game>/` via `mem_tree` and `mem_read` for squad notes, tile maps, and operator deployment order.
   - **Bullet-Time / Pause-First Planning**: In real-time tactical games with pause-deploy mechanics (such as *Arknights*), trigger the pause/slow-time control first before running multimodal reasoning so cloud VLM latency never misses a wave.
   - Execute drag-and-directional deployments in one atomic `device_act` macro:
     1. `{ "kind": "touch", "action": "swipe", "x": cardX, "y": 920, "toX": tileX, "toY": tileY, "durationMs": 350 }` (deploy onto tile).
     2. `{ "kind": "touch", "action": "swipe", "x": tileX, "y": tileY, "toX": dirX, "toY": dirY, "durationMs": 220 }` (set facing direction).
   - Register edge watchers (`device_watch` with `goalId`) for DP/cost recovery, Boss spawn banners, low-HP ROI luma drops, or stage result screens (`text_match` / `roi_luma` / `frame_delta`) instead of polling the model in a loop.

2. **3D Real-Time Action & Exploration (Mode C — Local Action-Policy Loop)**:
   - Never drive 15–30 Hz WASD locomotion or camera tracking over turn-by-turn cloud chat tools.
   - Delegate short-horizon real-time subtasks to the edge node's local VLA model (`GameScaling-0.8B/2B` or `NitroGen` endpoint) via `device_policy({ action: "start", goal: "...", goalId: "...", fps: 15, maxDurationMs: 20000, yieldOnHumanInput: true })` (legacy alias `device_autopilot` remains compatible).
   - Use `goal_stop({ goalId: "...", emergency: true })` or `device_policy({ action: "emergency_stop" })` immediately whenever the player requests manual control or a hazard occurs.

3. **Safety Guardrails & Post-Run Reflection**:
   - If the screen stays unchanged across consecutive observations, repeated actions fail, or the user takes over manually (`human.intervened`), stop clicking and transition to paused / `needs_attention`.
   - After each match or PVE run, summarize failure points, timing adjustments, and confirmed normalized `[0, 1000]` anchors into `/shared/games/<game>/stages/<stage>.md` via `mem_patch`.
