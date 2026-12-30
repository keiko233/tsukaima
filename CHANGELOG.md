# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [0.72.6] - 2026-12-30

### Added
- goals: add deterministic pipeline runner and MCP-first goal kind (#500) (b4185da2)

### Fixed
- deps: update dependency elysia to v1.4.34 (#502) (e4b084ab)
- deps: update dependency @tanstack/ai-compaction to v1.1.2 (#501) (0bcd3472)
- deps: update better-auth to v1.7.32 (#495) (3c2fd1b0)
- deps: update dependency @modelcontextprotocol/sdk to v1.32.3 (#496) (8e1d8cfe)
- deps: update dependency @tanstack/ai-anthropic to v1.4.2 (#499) (176c9373)
- goals,onebot: trace all goal tools, support timed GOAL_WAIT, and default OneBot channel (#497) (36ce2968)
- deps: update rust crate ashpd to 0.14 (#244) (3cdcc48b)

## [0.72.5] - 2026-12-30

### Fixed
- web,ui: make the WebUI usable on phones (#492) (d71d98e8)

## [0.72.4] - 2026-12-29

### Fixed
- schedules: support admin cross-session scheduling and platform-id lookup (#491) (91e99fc1)

## [0.72.3] - 2026-12-28

### Fixed
- web: keep live run ledger expanded across liveTurn updates (#490) (4fc639ad)
- web,ui: wrap long unbroken text to prevent horizontal overflow (#489) (ada81fac)

## [0.72.2] - 2026-12-28

### Fixed
- computer-use: resolve grounding, visual servo, live goal, and Wayland a11y bugs (#488) (c5e0997e)
- web,server: fix transcript stream state, ordering, and ledger details (#487) (b9c0d487)

## [0.72.1] - 2026-12-28

### Fixed
- ui: restore toast animations and stacked spacing (#486) (84f8b9c3)

## [0.72.0] - 2026-12-28

### Added
- server: update moved base inside proposal submit and allow re-submit (GAP-26) (#479) (09d4d73a)
- web: polish settings pages to match WebUI v2 boards (#474) (71694271)
- server: auto-commit workspace proposals and serve proposal-scoped diffs (GAP-21, GAP-22) (#465) (d2a15342)
- plugins: v2 plugin panels and optional host APIs (#462) (71d7e648)
- web: v2 plugins list and plugin page frame (#458) (72a833d1)
- device-control: WebUI v2 redesign for device screens (#459) (dcec145a)
- web: redesign tools compression and system maintenance settings (#457) (b4d8b003)
- web: redesign session defaults, personas, and prompts settings (#456) (0e5957c1)
- web: redesign settings frame, models, providers, appearance, and login (#453) (1c10a913)
- web: WebUI v2 Goals redesign (list, form, detail, ledger, panel) (#454) (c78b92f4)
- web: WebUI v2 Tasks section (Now, schedules, history, task panel) (#451) (ea46318e)
- web: add workspace change review, inline comments, and proposal merge (v2 PR 2) (#452) (48fdad9b)
- web: redesign workspace sidebar, transcript, composer, and panel (v2 PR 1) (#450) (e1fbdd58)
- web: v2 contacts (#448) (efa4a357)
- web: v2 session panel and behaviour settings (#447) (230e9e07)
- web: v2 chat list and transcript (#445) (2d9263b7)
- web: v2 library (#446) (c3231d19)
- web: v2 inbox (#444) (18d34687)
- web: v2 app shell, navigation and command palette (#438) (6ec8dcfe)
- web: component gallery (#433) (26855d61)
- workspace: queued message control and proposal review (#430) (83e384e2)
- ui: v2 overlays, undo toast and save bar (#427) (917bfb1b)
- admin: policy reset, persona unbind, contact editing and media upload (#428) (72587eaf)
- ui: v2 content components and run ledger (#426) (66da312c)
- ui: v2 form and action controls (#424) (1aec1e09)
- inbox: unified inbox feed and change event (#423) (54cc7762)
- ui: v2 design tokens and drift check (#422) (b0f9e808)
- media: media library API with provenance, favourites and range requests (#419) (b2ab1028)
- device-control: add closed-loop homography and gradient-ZNCC visual-servoed split-drag (#436) (fc54e796)
- device-control: register device_ground_and_act, enforce exec-mode/taint gates, and wire AndroidTouchRouter (#434) (c6e4e630)
- goals: add zero-thinking direct coordinate fast-actuator lane and wire CU 3.0 mode/reflex runtime (#431) (34bf0f25)

### Changed
- isolate module mocks between test files (#485) (ebaacf3f)
- webui: spec changes from design review 11 (#483) (c75a5a00)
- webui: spec changes from design review 10 (#478) (c567bf70)
- webui: spec changes from design review 9 (#477) (ceba24ba)
- webui: spec changes from design review 8 (#473) (fea6678c)
- webui: spec changes from design review 7 (#468) (bb37e67a)
- webui: spec changes from design review 6 (#467) (f62e230f)
- webui: spec changes from design review 5 (#461) (b5ba8acc)
- webui: spec changes from design review 4 (#460) (038a36bd)
- webui: spec changes from design review 3 (#449) (b2d775fc)
- webui: spec changes from design review 2 (#441) (7a424794)
- webui: spec changes from design review 1 (#435) (faf29335)
- webui-v2: page specs, data bindings and build split (#425) (44ef48c8)
- webui-v2: PR 1 — design foundations, component contracts and IA (#420) (1adc5c7c)

### Fixed
- web: final polish fixes from design review 11 (#484) (ec71991b)
- plugins: address design review 10 findings (#481) (87d9f659)
- workspace: address design review 9 before-release findings (#480) (f4dcf3fd)
- web: address design review 8 findings for tasks and goals (P-TK-21, P-TK-22) (#476) (e83013e7)
- web: address review 8 findings for inbox, chats, and library (#475) (95c61005)
- plugins: resolve WebUI v2 design review items PL1-PL14 (#472) (68c7978e)
- settings: address design review 6 findings (S1-S15, P-SE-47..56, GAP-24) (#471) (46719ec4)
- workspace: resolve design review findings B1-B5 and W1-W6 (#470) (491394da)
- device-control: address design review D1–D7 and adopt host contract (#469) (2c8fc423)
- web: address v2 chats and session panel review findings (#464) (465004f3)
- web: address tasks and goals review findings (B6, B7, T1-T9) (#466) (45f9a7d8)
- web: address library and contacts design review (#463) (e285ee9d)
- web: address inbox design review 3 findings (#455) (3162280f)
- web,ui: palette, More, rail and log dock details (#443) (bf511be8)
- web: shell frames, compact navigation and reconnection (#442) (29642ca5)
- ui: correct components after design review 1 (#439) (7319b424)
- server: search every active session, newest first (#437) (c687f292)
- web: repair policy form state, missing confirmations and silent failures (#418) (10662340)
- realtime,goals: fix Gemini Live transcript/idle protocol, route goals to gemini-live-1, and wire session pool (#429) (8d3cb74e)

## [0.71.0] - 2026-12-27

### Added
- tasks: add Agent Tasks Manager with explicit auto-detach, MCP SEP-1686, and live WebUI (#417) (f7fff478)

## [0.70.3] - 2026-12-26

### Fixed
- onebot: surface degraded outbound media instead of silent success (#416) (29352f69)

## [0.70.2] - 2026-12-26

### Changed
- core,db,docker: reduce runtime memory footprint and strip settled snapshot inline media (#414) (807a13f9)

### Fixed
- onebot,server: add outbound mentions, listMembers tool, and admin_host SQLite guardrails (#415) (ab7d1b1b)

## [0.70.1] - 2026-12-26

### Changed
- readme: simplify Research & Academic References section (61ef6dcf)

### Fixed
- audio,onebot: fix QQ voice ingestion, STT model invocation, and transcript visibility (#413) (3591c856)

## [0.70.0] - 2026-12-26

### Added
- computer-use-3: PR 4 — Waydroid hybrid plane coordinator and red-team suite (#411) (b3e8fd74)
- computer-use-3: PR 3 — Android scrcpy/MaaTouch transport and Linux relative pointer (#410) (fb65086e)
- computer-use-3: PR 2 — telemetry FSM, reflex rule engine, and capability gate (#409) (fe5d901b)
- computer-use-3: PR 1 — ADR 0018 v2, contracts, and motor runtime (#408) (acb1387c)

## [0.69.5] - 2026-12-25

### Added
- security,memory: add cross-step taint fence, post-action ROI verifier, and AWM workflow templates (#405) (61b27c71)
- goals: add flat hybrid action policy, masked fingerprint, and BacktrackAgent reflector (#404) (cf165ecd)
- device-control: add adaptive UI quiescence, cloud precision grounding, and remove grid_15x10 default (#403) (8ed7cca9)
- realtime: add persistent Live session pool, frame-delta gate, and atomic clipboard typing (#402) (48700d97)
- contracts: add Computer Use 2.0 grounding, quiescence, and safety schemas (#401) (45a73611)
- compaction: wire ADR 0016 parallel block compaction into Stage C three-tier compaction (#398) (56c3ea41)
- harness: wire ADR 0016 RuntimeBudgetMeter and MonotonicLoopGuard into step guard and goal budgets (#397) (8c14cc67)
- security: wire ADR 0016 multi-principal ACL into cross-session context rendering (#396) (6c2106af)
- mcp: wire ADR 0016 TOFU tool pinning and Stage I guard into McpManager (#395) (bb45c19b)
- harness: add Who&When/MAST trajectory attribution and export wave-2 harness modules (#394) (9960a6eb)
- persona,realtime: add CORE belief revision, SYCON critique, Jarvis barge-in, and PrecogUI pool (#393) (9d68c913)
- memory,tools: add MCP-Zero two-stage router and ACE/Selm playbook lifecycle (#392) (d53c9b9d)
- harness: add parallel block compaction, multi-turn constraint ledger, and context folding (#391) (2c1e1542)
- harness: add MeterRouter runtime budget meter and IAL-Scan monotonic loop guard (#390) (10a143dd)
- security: add Muses-Bench multi-principal ACL and ETDI/MCP-Guard Stage I (#389) (8e47ea33)

### Changed
- architecture: add ADR 0017 and Computer Use 2.0 specification (#400) (6c458b85)
- architecture: add ADR 0016 and literature wave-2 hardening spec (#388) (fab5faf8)
- workflows: split rolling tsbuildinfo cache and document LPT check pipeline (#386) (e4f21ce2)
- check: parallelize typecheck projects and overlap check pipeline stages (#385) (07919a75)
- test: add LPT duration-weighted multi-process test sharding runner (#384) (7bca7160)
- db: seed fresh domain databases from cached pre-migrated SQLite snapshot (#383) (55322139)
- auth: remove premature startup polling stall and add fast salted test KDF (#382) (1b8f68f8)

## [0.69.4] - 2026-12-25

### Changed
- realtime: precompute CommitJIT integer ROI bounds, maintain online tile centroids, and optimize worker queue (#374) (49a203be)
- runtime: memoize canonical tool args and legacy embeddings, unroll Float32 cosine, and accelerate PPR/tokenizer (#381) (42800fba)
- cache: coalesce CacheStream writes via in-memory ring buffer and skip cold empty VACUUM (#380) (8bc72e5c)
- startup: parallelize boot filesystem I/O, tune SQLite pragmas, and lazy-load heavy plugin deps (#379) (01c4725d)
- build: enable incremental tsc, parallel plugin i18n, server bytecode build, and slim container stage (#378) (febb016d)
- web: adopt fine-grained shiki/core JS engine, WOFF2-only fonts, and deferred CJK CSS (#376) (a52f4662)
- architecture: add ADR 0015 and literature-grounded performance optimization spec (#375) (cfb52804)

## [0.69.3] - 2026-12-25

### Fixed
- onebot-napcat: read inbound files when NapCat only returns a local path (#373) (da8f86cf)

## [0.69.2] - 2026-12-25

### Added
- server: page through large text files with admin_host (#372) (9245cb4d)
- media: read local PDF files page by page (#371) (13dbd44a)
- media: read local HEIC and AVIF images (#370) (20540951)
- server: expire stored copies of local media files (#367) (99460153)
- media: let the bot open local images without posting them to chat (#366) (86161159)

### Changed
- server: replace admin_exec and admin_file_* with admin_host (#369) (4fd21e74)

## [0.69.1] - 2026-12-24

### Fixed
- server: pass schemas and arguments to maintenance workspace tools (#365) (efe26df9)

## [0.69.0] - 2026-12-24

### Added
- memory,goals: add contrastive procedural strategy distillation, FadeMem decay, and in-RAM CSR PPR recall (#357) (23b4bce1)
- security: add sub-millisecond symbolic privilege proxy and pre-persistence memory taint quarantine (#363) (75328845)
- realtime,device-control: add fast-slow turn fence coordinator, CommitJIT guard, and decomposed grounding (#362) (0472408c)
- server: add shared-prefix group proactive deference ledger and human self-repair verifier (#361) (531a2310)
- goals: add BATS budget tracker, deterministic LIFO saga compensation, and dual-control pass^k (#360) (7009d081)
- core: add deterministic tool supersession, error protection, and post-compaction persona anchor (#359) (ccbc221c)

### Changed
- cite academic references in README and mark literature-grounded design guidelines [skip ci] (b35b30d1)
- specs: add ADR 0014 and full-stack 2026 literature hardening spec (#358) (ab60cfaa)

## [0.68.2] - 2026-12-24

### Fixed
- onebot-napcat: survive late action replies and fix bot avatar reads/writes (#356) (3bec77e7)

## [0.68.1] - 2026-12-23

### Added
- onebot-napcat: add viewAvatar tool for QQ user and group avatars (#355) (1728cba2)

### Changed
- rewrite README to match the current architecture [skip ci] (a41647ab)
- docker,ci: decouple OCI layers with COPY --link, isolate gh/uv and web dist, strip inlang cache, and export zstd (#354) (c89c41bc)

## [0.68.0] - 2026-12-22

### Added
- memory: add L0 budget floor, lossless microcompaction, and multi-surface integration (#353) (139c3ac0)
- memory: add L1 bi-temporal VFS and 60ms RRF hybrid recall (#351) (e199e7cd)
- memory: add L2 lossless episode archive and constructive episode tools (#350) (52999df1)

## [0.67.2] - 2026-12-18

### Fixed
- server: sync admin_config patch keys and add live goal timeout diagnostics (#349) (14258ace)

## [0.67.1] - 2026-12-18

### Added
- goals: add optional audio.live_interactive runner for device goals (#348) (7d1f4b75)

## [0.67.0] - 2026-12-18

### Added
- realtime: device target selection and binding for Realtime Co-Pilot (#347) (ac050d7d)

## [0.66.0] - 2026-12-18

### Added
- realtime: routes, RPC router, lifecycle wiring (3f2) (#345) (1b9936e4)
- realtime: session manager, liveness reaper and server websocket bridge (3f1) (#344) (766438b1)
- web: zero-SDK realtime WebRTC client (4c) (#343) (7b39e8bb)
- web: realtime video compositor (4b) (#342) (3479880f)
- web: rolling captions reducer (4a) (#341) (c75427f9)
- realtime: frame poller and tool bridge with two-phase approval (3e) (#340) (5b959530)
- server: zero-SDK Gemini Live Interactions client and broker methods (3b) (#339) (5e3544d7)
- realtime: target lease, frame fence ring and 4-signal stale call gate (3c) (#338) (53ae2825)
- server: add the realtime usage tracker (3d2) (#337) (3c006908)
- server: add the duplex prompt harness (3d1) (#336) (29176b0e)
- server: seed gemini live models and keep them out of tts/transcribe roles (3a) (#335) (9587e2e2)
- goals: strip device_exec from goals spawned by realtime (2e) (#334) (d28dbcf8)
- device-agent: Layer 0 redaction before ROI crop, self-WebUI masking, FNV-1a focus hash (1a) (#333) (465494b2)
- device-control: non-clobbering observe, focus hash on local targets, per-node runner epoch (1b) (#332) (9ec95bfd)
- contracts: realtime co-pilot schemas, admin.realtime contract and LiveSessionPort types (2c) (#330) (a140bb7a)
- core: constructive realtime agent surface with permanent denials (2d) (#331) (ebf67606)
- server: audio.live_interactive role, usage duration/cost fields, routing view extraction (2b) (#329) (8d9b83c1)
- sdk: live model capabilities and model-list helper extraction (2a) (#328) (707e51fb)

### Changed
- specs: add Realtime Co-Pilot Agent and Live Interactions spec (#327) (b90eb596)

## [0.65.0] - 2026-12-17

### Added
- device-goal: anti-trial-and-error vision and stagnant-screen guidance (#325) (6cd030da)
- device-control: inline JPEG frames, fine SoM grid, ROI zoom, and action trail overlay (#324) (874995fb)
- device-control: capture observeAfter frames and sync Wayland input (#323) (29676048)
- device-control: add gesture hold timing fields to contracts, ADB driver, and Linux agent (#322) (7ff79abe)

## [0.64.0] - 2026-12-17

### Added
- web: Goal notebook in the WebUI, memory project filter and docs (4/4) (#320) (6a49ff3a)
- goals: note-taking protocol, journal fallback and ephemeral nudge (3/4) (#319) (b1a299f4)
- memory: Goal read lineage, notebook mounts and a write chroot (2/4) (#318) (5884b552)
- goals: notebook key per Goal, notebook-memory spec and canonical owner (1/4) (#317) (02dabdfa)

### Fixed
- image: keep dependency layer cached across releases (#316) (ff38f972)

## [0.63.4] - 2026-12-17

### Fixed
- device-control: persist floating viewer across pages (#315) (5571ed37)

## [0.63.3] - 2026-12-17

### Fixed
- device-agent: scale H.264 streams correctly and encode on the GPU (#314) (652ccd82)

## [0.63.2] - 2026-12-17

### Added
- device-control: larger live preview, floating and pop-out read-only viewers (#311) (6e9bff13)

### Fixed
- device-control: support self-signed TLS for agent install and wss (#313) (e52c8727)
- goals: stop cut-off turns completing Goals and count real tool calls (#312) (4c78c4cc)

## [0.63.1] - 2026-12-17

### Fixed
- goals: coalesce mid-step watcher wakeups so GOAL_WAIT never strands (#310) (f02d9e44)

## [0.63.0] - 2026-12-17

### Added
- goals: add bounded opt-in auto-recovery (#308) (cd9a0802)
- goals: record Goal step trace and show it as a timeline (#307) (bfa72c3f)
- device-control: add continuous path gestures and drag dwell (#306) (6973ef60)
- settings: make decision.fast picker list vision chat models (#305) (b0e7a31c)
- web: show the goal execution process like chat and workspace (#303) (a57e1cd0)

### Fixed
- goals: allow parent chat to read Goal status after notifications (#304) (69529f16)

## [0.62.1] - 2026-12-17

### Fixed
- server: supervise Goal steps by activity instead of a fixed wall-clock timeout (#302) (4366dfb2)

## [0.62.0] - 2026-12-17

### Added
- ci,server: publish multi-arch images and add upstream-only image upgrade mode (#299) (3d824fca)
- skills: autonomous skills v2 (proactive invocation, skill_patch, distillation nudge) (#301) (fc4782d7)

### Fixed
- web,server: keep goal sessions out of chat and route them to /goals (#300) (9ea494d2)

## [0.61.0] - 2026-12-17

### Added
- core,server: add runtime capability fingerprint and durable session epoch delta (#296) (f2ebd166)
- core: add Chat step-budget wrap-up, device-to-goal handoff guard, and fallback reply (#295) (105844fc)
- device-control: add Chat-vs-Goal routing hints to turnContext and device_observe (#294) (be4cd9e4)
- server: route Fast-Path visual decisions through the plugin model API (#298) (e9c07692)

### Changed
- specs: add Chat step-budget guard, device-to-goal handoff, and runtime epoch spec (#293) (9d08e583)

## [0.60.1] - 2026-12-17

### Fixed
- contracts,device-control: accept fast_path capabilities in node.hello (#292) (601f5fda)

## [0.60.0] - 2026-12-17

### Added
- server: implement cloud decision fast-path runner, risk gate, and non-bumping checkpoint fencing (#289) (2acf21b0)
- device-control: wire TSKB_EXT_FENCE_V1 handshake, takeover stamping, and fast-path RPCs (#288) (1b498619)
- device-agent-linux: implement Layer 0 fenced fast-input, Wayland privacy/SoM/clipboard, and preemption (#287) (53a7e91a)
- contracts: add cloud decision fast-path contracts, TSKB_EXT_FENCE_V1, and unified codec IDs (#286) (9b5c05a8)

### Changed
- specs: add cloud decision fast-path v6 specification (#290) (d41a62f2)

## [0.59.1] - 2026-12-16

### Fixed
- device-control: restart existing agent service on reinstall (#285) (e916235b)

## [0.59.0] - 2026-12-16

### Added
- server: wire durable bidirectional AgentSteerBus between chat, workspace, and goal (#283) (38561e4c)
- mcp,server: offload heavy MCP tools to scoped task workspaces (#282) (bb56800e)
- coding,server: unify exec/fs/config/runtime tools under principal-bound router (#281) (ded90556)
- core,server: enforce constructive surface-scoped tool isolation (#280) (77fd0e27)
- db,core,server: persist agent lineage and frozen auth chains (#279) (dd992f5d)

### Changed
- specs: add agent workflow isolation and bidirectional steer spec (#278) (48054ef4)

## [0.58.5] - 2026-12-16

### Fixed
- device-control: repair pointer down/up, targetId collisions, and token revocation (#277) (d57e311f)

## [0.58.4] - 2026-12-16

### Fixed
- perf: automate harness history retention (#276) (43df815f)
- device-control: repair Wayland capture and add one-line agent install (#275) (94fcb585)
- streaming and RunSteps consistency (#274) (b276295b)

## [0.58.3] - 2026-12-16

### Fixed
- perf: speed up chat history loading (#273) (03313673)

## [0.58.2] - 2026-12-16

### Fixed
- device-control: match native agent release asset names (#272) (785ce926)

## [0.58.1] - 2026-12-16

### Changed
- core: decompose chat-host.ts into four state-owning collaborator modules (PR 25) (#269) (7f1ebf53)
- sdk: decompose bridges.ts into cohesive model, media, and tool-extension modules (PR 24) (#268) (610146d8)
- server: prune legacy Pi transition shims and deprecated memory/context APIs (PR 23) (#267) (875e42c7)
- server,sdk,contracts,plugins: invert reverse plugin imports and promote neutral contracts (PR 22) (#266) (aa5b22ed)
- monorepo: eliminate all 14 import cycles and add check-cycles guard (PR 21) (#265) (b3f3134e)

### Fixed
- ops: scope release changelog to previous tag (#271) (7566119a)

## [0.58.0] - 2026-12-16

### Added
- server: wire V2 consolidated admin tools and code_run additively (PR 18) (#261) (c1280c90)
- core,server: unify surface policy, workspace AuthChain bridge, and RunWatchdog agent_spawn (#257) (f26553be)
- server: add AgentProfile registry, native agent_* subagent tools, and Goal AuthChain bridge (#256) (02b58090)
- coding,server: add unified ProcessExecutor and fail-closed code_run tool (#255) (60b1c9be)
- server: wire AuthChain factory, consolidated admin tools, and PluginHost policy precedence (#254) (33bc54fd)
- core: add AgentBase kernel, AuthChain, ToolPolicyGate, SubagentBus, and spec (#253) (56cca102)
- device-control: add SSH one-click native Linux agent install, upgrade, status, and uninstall (#251) (78af8074)

### Changed
- server: break lifecycle/workspace import cycles and split plugin-host broker/rpc (#263) (5153435a)
- sticker-meme: prune legacy choose token path and hygiene.purgeTokens (#262) (f29639ed)
- core,server,sdk: decouple server and core from plugin internals (PR 17) (#260) (79ebbc80)
- server,plugins: prune dead code, fix history plugin check, and unify media routing binding (#259) (7f8f3f19)

### Fixed
- goals: add step watchdog timeout, non-versioned heartbeat, observe timeout, and catch reschedule (#250) (eea725d6)

## [0.57.2] - 2026-12-16

### Fixed
- ops: sync Cargo.lock version during release bump (df896c16)

## [0.57.1] - 2026-12-16

### Added
- device-control: add WebUI keyboard FAST_INPUT mapping and Linux agent quick-connect UX (#246) (98f1bcd9)
- device-agent-linux: implement native Linux backends, keymap, doctor, and systemd CLI (#245) (650d1fe6)

### Changed
- device-agent-linux: add Cargo version sync, CI checks, multi-arch release packaging, and installer (#247) (fed93868)

### Fixed
- goals,device-node: fix multimodal Goal vision, admin shell auth, target health, and Unity motionevent drag (#248) (3fabd506)

## [0.57.0] - 2026-12-15

### Added
- device-agent-linux: add Rust native Linux desktop agent with TSKB v1 and PipeWire/EIS (#242) (be3c91dd)
- device-control: add WebCodecs canvas renderer and binary fast-input takeover UI (#241) (2435ec05)
- device-control: add binary WS gateway handling and zero-copy stream relay (#240) (1c959ccf)
- contracts: add Linux native agent spec and TSKB v1 binary transport protocol (#239) (64fac67d)

### Fixed
- deps: update dependency @fontsource-variable/inter to v5.3.2 (#238) (62cfeaf7)

## [0.56.0] - 2026-12-15

### Changed
- harness: split oversized chat-host, reply-dispatcher, and conversation-router modules (#236) (89274567)
- harness: unify outbound text sanitization and fix rhythm rewrite gating (#234) (261bb53c)
- harness: remove dead compaction/run-hooks stacks and deduplicate ModelPortTextAdapter (#232) (9322f433)

### Fixed
- harness: align persona/style memory rules and close decision-gate regex bypasses (#235) (388dff7b)
- harness: preserve prefix cache across tool rounds and align compaction/policy prompts (#233) (a9d6f038)

## [0.55.1] - 2026-12-15

### Fixed
- web: tidy settings layout, unify selects, and harden save flows (#231) (dac904c4)

## [0.55.0] - 2026-12-15

### Added
- goals: add non-blocking goal execution surface (#230) (6842d0a3)

## [0.54.0] - 2026-12-15

### Added
- webui: add plugin workbench sidebars and focused panels (#229) (754a693a)

### Fixed
- device-control: repair KDE and Waydroid input routing (#228) (e7cd1533)

## [0.53.3] - 2026-12-14

### Added
- web: redesign plugin sidebar and WebUI information architecture (#225) (a9201bcc)

### Changed
- remove harness-owned progress, interject, and failure replies (#227) (f533e24d)

### Fixed
- deps: update dependency @tanstack/ai-gemini to v1.6.0 (#226) (54f6023f)
- deps: update dependency @tanstack/ai-anthropic to v1.4.0 (#222) (13f3293e)

## [0.53.2] - 2026-12-14

### Added
- redesign IM progress notices with typing and persona-aware updates (#224) (c15bc492)

## [0.53.1] - 2026-12-14

### Fixed
- device-control: state feedback, takeover WS lifecycle, and Wayland probe refactor (#223) (5abd14a3)

## [0.53.0] - 2026-12-14

### Added
- device-control: semantic a11y, fast capture, and high-FPS vector SoM console (#221) (1b323209)

### Fixed
- deps: update dependency @tanstack/ai-compaction to v1.1.1 (#219) (9b034f8e)

## [0.52.0] - 2026-12-14

### Added
- device-control: multimodal tool vision, SoM overlay, and live preview/takeover console (#220) (922cd467)

## [0.51.1] - 2026-12-14

### Fixed
- core,server: bound chat working progress notices to once per turn (#218) (3dcbbd1d)

## [0.51.0] - 2026-12-14

### Added
- device-control: built-in host Linux SSH and embedded Waydroid bridge (#217) (93556b8b)

### Fixed
- deps: update dependency es-toolkit to v1.54.0 (#212) (89c51295)

## [0.50.0] - 2026-12-14

### Added
- web: add full-duplex realtime voice calls (#215) (169faf26)
- web: add persona voice UX and chat microphone input (#214) (177c727d)
- speech: add persona voice contracts, STT routing, and multi-backend TTS (#213) (71b3ed03)

### Fixed
- deps: update dependency typebox to v1.4.9 (#211) (941420d7)
- deps: update ui-sdk monorepo to v0.1.0-beta.25 (#210) (13d0d67a)

## [0.49.5] - 2026-12-13

### Fixed
- core,server: keep long IM turns responsive (#208) (b291f2a8)
- deps: update dependency @tanstack/ai to v1.13.1 (#209) (f926e58f)
- deps: update dependency @tanstack/ai-gemini to v1.5.0 (#206) (581c6cdf)

## [0.49.4] - 2026-12-12

### Fixed
- server,onebot-napcat: suppress post-send internal meta-reports in chat (#207) (412b2e89)
- deps: update dependency @tanstack/ai to v1.13.0 (#205) (b204985d)
- deps: update fontsource monorepo to v5.3.1 (#204) (f2191cce)

## [0.49.3] - 2026-12-11

### Added
- device-control: built-in Host ADB direct connect, wireless pairing, mDNS discovery & auto-reconnect (#203) (b7c08c8d)

### Fixed
- deps: update dependency keyv to v6.2.0 (#199) (b91ca598)

## [0.49.2] - 2026-12-11

### Added
- sdk,server: single-port plugin ingress and Better Auth machine tokens (#200) (bc827ad5)

### Changed
- device-control: migrate to host single-port ingress and Better Auth (#201) (250ba8a9)

## [0.49.1] - 2026-12-11

### Added
- web: graphite redesign with unified settings and plugin surfaces (#198) (4ed427c7)

### Fixed
- deps: update dependency @keyv/sqlite to v6.2.0 (#186) (226e4c88)

## [0.49.0] - 2026-12-11

### Added
- device-node: add cross-platform edge daemon for desktop OS, Android scrcpy/ADB, and VLA autopilot (#195) (eebb75f6)
- device-control: add built-in embodied device and game control plugin (#194) (191acc2f)

### Changed
- device-control: add end-to-end WS gateway, OS/Android driver, watcher, autopilot, and safety fence tests (#196) (c7fda14d)
- docs(specs),feat(contracts): add embodied device control specification and protocol contracts (#193) (c314a1c6)

## [0.48.0] - 2026-12-11

### Added
- memory: implement Scoped Memory VFS engine, mem_* tools, and context-provider decomposition (#190) (1049f41b)
- db,contracts: add Scoped Memory VFS schema, FTS5 trigram index, and contracts (#188) (339c7834)

### Changed
- memory: add Scoped Memory VFS, FTS5 trigram, and policy isolation tests (#191) (49102957)
- memory: decompose memory-service and memory-consolidation with FTS5 trigram recall (#189) (952698c6)
- specs: add Scoped Memory VFS specification and migration plan (#187) (61962715)

### Fixed
- deps: update better-auth to v1.7.30 (#183) (2f9b60f7)

## [0.47.7] - 2026-12-10

### Changed
- update envelope header expectations for [msg:<id>] (#184) (8e8c5590)

### Fixed
- reply: preserve message ids for quote targeting across turns (#182) (7ec3093b)

## [0.47.6] - 2026-12-10

### Changed
- modularize lifecycle, API contracts, and DB schema (#180) (91caaa90)

### Fixed
- media,sandbox: sniff video MIME types, stage video inputs, and mount /etc/alternatives in bwrap (#181) (76ca6fe5)

## [0.47.5] - 2026-12-10

### Fixed
- server: allow workspace worktrees and sandboxes in local media roots (#179) (2e080260)

## [0.47.4] - 2026-12-10

### Added
- server,web: automatically manage workspace task status (#177) (8c60abb8)

### Fixed
- onebot-napcat: split text and media into separate outbound messages (#178) (500edd79)

## [0.47.3] - 2026-12-09

### Added
- web: render message markdown with @tanstack/markdown (#176) (90fc9820)

### Fixed
- deps: update fontsource monorepo (#171) (c8b67eaf)

## [0.47.2] - 2026-12-09

### Fixed
- server: rebind cross-day IM schedules to the current session (#175) (50183b15)

## [0.47.1] - 2026-12-09

### Fixed
- core: make IM conversation history native to TanStack (#174) (0a9075ce)

## [0.47.0] - 2026-12-09

### Added
- coding,server,mcp: relax sandbox/workspace limits and enable direct MCP media passthrough (#173) (e083805c)

## [0.46.2] - 2026-12-09

### Fixed
- server: route responses-mode decision choice and recognize provider decision models (#172) (62dfddde)

## [0.46.1] - 2026-12-09

### Fixed
- web: stream live turns via MESSAGES_SNAPSHOT only (#170) (f1a61b2b)

## [0.46.0] - 2026-12-09

### Added
- server: let agent decide reply quoting (#167) (d77f2e2f)

### Fixed
- core: sanitize leaked chat transcript lines from outbound replies (#169) (fe15105b)
- coding,web: isolate workspace round text and split live turn rounds (#168) (c6acab92)

## [0.45.5] - 2026-12-09

### Added
- server: let a decision model own undirected group replies (#165) (fbf8b184)

### Fixed
- onebot-napcat: resolve local media paths before sending (#166) (17187723)

## [0.45.4] - 2026-12-09

### Fixed
- server: discover embedding models from Magpie catalogs (#164) (ddea6769)

## [0.45.3] - 2026-12-09

### Added
- web,server: refactor conversation stream with TanStack AI (#162) (80455b55)

### Fixed
- web: keep transcript scrolled to bottom below baseline banner (#163) (431fb1dc)
- deps: update dependency motion to v15 (#159) (c0d1bbbd)

## [0.45.2] - 2026-12-09

### Fixed
- server: derive reply dedup from durable outbound rows and single-flight answers (#161) (04b2c8d0)

## [0.45.1] - 2026-12-09

### Fixed
- web: show no-enabled-models status for saved AI provider keys (#160) (1051685d)
- deps: update dependency typebox to v1.4.8 (#158) (b6c12e98)

## [0.45.0] - 2026-12-09

### Added
- ai-providers: built-in TanStack AI Providers & Model Settings, remove plugins/openai-compatible (PR 6) (#155) (3147785c)
- server,web: mount harness SSE endpoints and migrate WebUI to SessionView (PR 5) (#154) (216c0df4)
- core,server: TanStackConversationHost replacing pi-durable and full outbound emoji guardrail (#153) (57946a19)
- core,acp,mcp,server: TanStack persistence, adapters, compaction, and MCP MediaStore bridge (#151) (adc6662d)
- architecture: TanStack AI harness foundation, Drizzle schema, contracts, and emoji guardrail (#150) (11834948)

### Changed
- core,coding,chaos,server: remove @earendil-works/* and packages/durable, migrate chaos drills to TanStack AI (#156) (b6e77cd4)
- coding,server: replace pi-coding-agent with TanStackWorkspaceRunner (#152) (d025285b)

## [0.44.1] - 2026-12-08

### Fixed
- openai-compatible: discover gateway embedding models and honor upstream capability flags (#149) (6f98e89e)

## [0.44.0] - 2026-12-08

### Added
- media-understanding: delegate unreadable inbound media to capable models (#148) (8b11d896)
- models: compact model cards and unified role routing (#147) (9d2333c8)
- webui,chat: show cross-day compaction progress and handoff summary (#145) (b157481e)
- models: strict upstream sync, capability inference, and Responses API (#144) (f762579c)
- chat,memory: propagate admin behavior directives across sessions (#143) (c8104e78)

### Changed
- media: move image and video generation into built-in plugins (#146) (f0b1a97f)
- plugins: remove the built-in web-lookup plugin (#142) (90417298)

## [0.43.2] - 2026-12-08

### Added
- chat,onebot: inject administrator authority prompts when OneBot adminUsers is configured (#141) (fa8b7d89)

## [0.43.1] - 2026-12-07

### Added
- memory,chat: harden consolidation, humanization, and switch-aware prompts (#140) (f8ac00a8)

## [0.43.0] - 2026-12-07

### Added
- chat: improve internet-culture fluency (#139) (56765a18)

## [0.42.4] - 2026-12-07

### Fixed
- mcp,docker: expose dataDir mcp/bin on PATH and persist uv tools (#138) (19461540)

## [0.42.3] - 2026-12-07

### Fixed
- personas,context: remove persona versioning, skip rollover seeding on persona change, and gate runtime hints (#137) (2251e8c0)

## [0.42.2] - 2026-12-07

### Added
- sessions,web: add session deletion support (#136) (1a0f82d2)

## [0.42.1] - 2026-12-07

### Fixed
- core,context: collapse mid-session system section updates and gate live-replies on includeRuntimeContext (#135) (8edcb69f)
- deps: update ui-sdk monorepo to v0.1.0-beta.24 (#130) (deb68672)

## [0.42.0] - 2026-12-06

### Added
- web: add data hygiene maintenance controls (#132) (2472d185)
- hygiene: add deterministic hygiene rpc and heuristic sticker detection (#131) (13ce9d78)

### Fixed
- deps: update better-auth to v1.7.29 (#129) (f4ecd95c)
- deps: update orpc to v1.17.3 (#123) (d6f0e2d8)

## [0.41.0] - 2026-12-05

### Added
- hygiene: add DataHygieneService, controlled maintenance tools, and lifecycle wiring (#126) (0dba6f5f)
- workspace: add isolated maintenance workspace kind and migrate tool-compression (#125) (35a6c113)
- hygiene: add Tier 1/2 memory, sticker, and runtime retention primitives (#124) (286d850f)

### Fixed
- deps: update ui-sdk monorepo to v0.1.0-beta.18 (#121) (85089187)

## [0.40.2] - 2026-11-29

### Fixed
- acp: exclude reference images and .user_uploaded from media artifacts (#120) (5bd10364)

## [0.40.1] - 2026-11-29

### Fixed
- acp,server: fix ACP media generation and chat discovery (#119) (441fd68c)

## [0.40.0] - 2026-11-29

### Added
- acp,workspace: support ACP workspace executors and pure-media model resolution (#118) (051ac4f2)

## [0.39.0] - 2026-11-29

### Added
- tools: add runtime tool description compression, hooks, scheduler, and settings UI (#117) (2bd15048)

### Fixed
- deps: update orpc to v1.16.6 (#115) (c58be99c)

## [0.38.0] - 2026-11-28

### Fixed
- memory,humanize: preserve cross-day memory continuity and curb persona/bot-tone defects (#116) (3eaf727b)

## [0.37.6] - 2026-11-28

### Fixed
- acp: detect antigravity auth status from oauth token file (#114) (c7c63e4a)

## [0.37.5] - 2026-11-28

### Fixed
- acp: restore active login session on mount and hoist login card (#113) (aa9c733b)

## [0.37.4] - 2026-11-28

### Fixed
- acp: keep login stdin open and support submitting auth code (#112) (ea74fd20)

## [0.37.3] - 2026-11-28

### Added
- acp: add CLI login buttons and auth flow (#111) (467c1be4)

## [0.37.2] - 2026-11-28

### Added
- acp: support one-click agy CLI install and uninstall (#110) (ff2c8d36)

### Fixed
- deps: update better-auth to v1.7.28 (#109) (fcf2c6e8)

## [0.37.1] - 2026-11-27

### Fixed
- web: clip root document overflow to prevent double scrollbars (#108) (66a6c685)

## [0.37.0] - 2026-11-27

### Added
- acp: add scoped MCP chat-tool bridge (#106) (4c270187)
- acp: add WebUI runtime manager and profile configuration panel (#105) (fdf3e843)
- acp: register ACP model, media, runtime, and capability providers (#104) (067a6d29)
- acp: add stdio protocol client, process pool, artifact sandbox, and runtime installer (#103) (68418148)

## [0.36.0] - 2026-11-27

### Added
- media: add async video generation port, durable polling, and delivery (#101) (6bfec0fc)
- media: add generateImage capability port and generate_image tool (#100) (0be860d6)
- models: unify decision models under capability port and hydrate model policies (#99) (aec7728a)
- models: aggregate multi-provider model ports and multi-profile openai-compatible (#98) (d5dcf0fe)

### Fixed
- deps: update orpc to v1.16.5 (#94) (75343b56)

## [0.35.5] - 2026-11-26

### Fixed
- scheduler: preserve admin creator privileges on scheduled turns (ed141169)

## [0.35.4] - 2026-11-26

### Fixed
- live-run: stop duplicating streamed rounds in the timeline (#96) (63a54474)

## [0.35.3] - 2026-11-26

### Fixed
- web: make session inspector resizable and stop tab overflow (#95) (852984a3)

## [0.35.2] - 2026-11-26

### Added
- web: make chat sessions read-only and drop composer hints (#92) (b9b8e3f9)

## [0.35.1] - 2026-11-25

### Added
- web: adopt Bricolage Grotesque, Smiley Sans, Outfit, and LXGW Neo XiHei (#91) (a5c49ac7)

## [0.35.0] - 2026-11-25

### Added
- workspace: add isolated sandboxed workspaces for non-admin users (#90) (a0504942)

## [0.34.0] - 2026-11-25

### Added
- web: unify shell, directory, tasks, memories, and chat inspector to editorial theme (#88) (a63f6bd3)
- plugins: refactor plugin host and plugin panels to flat editorial rows (#86) (ce6b7c77)
- web: refactor settings pages to zero-card editorial layout (#85) (0fa9fb21)
- ui: editorial redesign foundation with ui-sdk and self-hosted fonts (#84) (a12224e9)

## [0.33.4] - 2026-11-25

### Fixed
- server: default admin ops root to dataDir for skill and MCP files (#87) (2a7dec11)

## [0.33.3] - 2026-11-25

### Fixed
- server: split run segments on IM steer/outbound and dedup stream lines (#83) (4070659e)

## [0.33.2] - 2026-11-25

### Fixed
- schedules: bind caller authority and isolate scheduled turns (#82) (5c021cdf)

## [0.33.1] - 2026-11-25

### Fixed
- web: keep the app shell fixed on short viewports (#81) (2407891e)

## [0.33.0] - 2026-11-25

### Added
- timeline: unified run timeline and sticker context fix (#79) (34f19d40)
- server: expose graceful restart tools to admin and workspace agents (#80) (5422b462)

### Fixed
- sticker-meme: retry transient vision provider failures (9b631855)
- sticker-meme: reclassify replaces stale labels instead of merging them (b495d368)

## [0.32.0] - 2026-11-25

### Added
- web: render unified seq-ordered timeline and round-grouped run steps (#77) (33429ca4)
- server: unify run timeline persistence, seq ordering, and steer/interrupt lifecycle (#76) (51f3c9f5)
- timeline: add conversation run segments schema and contracts (#75) (a8d1bffe)

## [0.31.2] - 2026-11-25

### Changed
- docker: drop bundled Node runtime and recommend bunx (#74) (a02cca44)

### Fixed
- deps: update dependency motion to v14 (#69) (d0de1b9a)

## [0.31.1] - 2026-11-25

### Fixed
- chat: consult gate during throttled activity and match CJK short aliases (#73) (02433049)

## [0.31.0] - 2026-11-25

### Added
- sticker-meme: inject proactive sticker decision prompt in turn context (#72) (2390c32e)

## [0.30.2] - 2026-11-25

### Added
- sticker-meme: add sticker view tool and deliver tool-result images (#71) (3905726d)
- sticker-meme: detailed vision descriptions and compact search output (#70) (3d4f17ce)

## [0.30.1] - 2026-11-25

### Fixed
- upgrade: handle overlayfs EXDEV when swapping WebUI dist (#68) (cd3e4b49)

## [0.30.0] - 2026-11-25

### Added
- chat: add agent self-tuning, anti-interjection guards, and turn-context participation harness (#67) (3386af4b)

### Fixed
- deps: update dependency jsdom to v31 (#66) (6c425d16)

## [0.29.0] - 2026-11-25

### Added
- upgrade: make in-container upgrades self-sufficient (#64) (dc7c284f)

### Fixed
- deps: update dependency typebox to v1.4.7 (#58) (a54fa727)

## [0.28.0] - 2026-11-24

### Added
- mcp: support OAuth 2.1 and bearer authentication for HTTP MCP servers (#60) (2bdf3af1)

## [0.27.0] - 2026-11-24

### Added
- mcp,skills: add admin vs everyone access scope (#59) (ff6e3c71)

## [0.26.0] - 2026-11-24

### Added
- server: add admin settings and configuration management tools (#55) (4efb4925)
- server,mcp,skills: add admin chat tool parity for bash, skills, MCP, and prompts (#54) (d11b9dea)

## [0.25.1] - 2026-11-24

### Added
- outbound: support sending stickers and media across conversations (#50) (ffc67811)

### Fixed
- chat: include unique ID in chat dialogue, quotes, and memory person cards (#51) (c67e1ca3)

## [0.25.0] - 2026-11-24

### Added
- server: add admin-only terminal and file operation tools (#41) (3b932cbe)
- skills: support nested categories and Hermes metadata (#40) (96d4c476)
- mcp: run python and npx stdio servers in the runtime image (#39) (7c3aff29)

### Fixed
- sticker-meme: preserve MP4 frame rate and use palettegen for smooth GIF conversion (#49) (6029e518)
- deps: update better-auth to v1.7.27 (#47) (e27c18e9)
- deps: update orpc to v1.16.4 (#48) (efb0c121)

## [0.24.1] - 2026-11-22

### Fixed
- sticker-meme: surface URL import and uncategorized stickers in admin UI (#38) (99e10509)

## [0.24.0] - 2026-11-22

### Added
- sticker-meme: steal stickers from QQ chat and import from URLs (#37) (dcf96e60)

### Fixed
- core,contracts: avoid upscaling minimal reasoning and raise default gate timeout (#36) (d9f1b9e3)

## [0.23.0] - 2026-11-22

### Changed
- adopt es-toolkit for object and collection shaping (#34) (9d00a349)

### Fixed
- core,server: resume interrupted durable runs on startup (#35) (a1904ca6)
- web: hide Tsukaima target option in external chat composer (#33) (86572506)

## [0.22.1] - 2026-11-22

### Fixed
- gate,core: request minimal reasoning and larger token budget for gate decisions (#32) (b1d0281a)

## [0.22.0] - 2026-11-22

### Added
- web,server: display reply quote previews in WebUI transcript (#31) (9252a1ba)
- server: add cross-session chat history search and read tools (#29) (fcfa3f7d)

### Fixed
- server: dispatch workspace_spawn turns and notify parent session (#30) (d895fc22)

## [0.21.2] - 2026-11-22

### Fixed
- core,server: prevent duplicate streamed line delivery and strip across blank lines (cfc0d771)

## [0.21.1] - 2026-11-22

### Fixed
- skills: add config schema i18n keys and translations (4a9fc449)

## [0.21.0] - 2026-11-22

### Added
- web: sync mid-turn bubbles and deduplicate live run preview (3ab9c67d)
- core,server: add safe incremental streaming line flush (fa1494c6)
- sticker-meme: make sticker-meme.send emit immediately (b71f5ace)
- sdk,server: add conversation-scoped immediate outbound emit on shared lane (7a0aa975)
- core,server: add TurnEmissionTracker and upgrade mid-turn narration (d4a7e49a)
- skills: add the WebUI panel, messages, and docs (b0e0ccf7)
- server: wire the skills catalog into turn context (e3e8aa8a)
- skills: add the agent skills loader plugin (0e602e11)
- contracts: add agent skills schemas (dc33ecd2)

### Fixed
- skills: align package version with 0.20.2 (e759ff60)

## [0.20.2] - 2026-11-21

### Fixed
- core: preserve current-turn reasoning_content and harden thinking sanitization (8a9c4723)

## [0.20.1] - 2026-11-21

### Fixed
- lifecycle: install dependencies before executing update restart (#28) (b86b4893)

## [0.20.0] - 2026-11-21

### Added
- sticker-meme: improve pack discovery, search fallback guidance, and turn-context pack summary (#26) (d518bce7)
- sdk: normalize model-facing plugin tool names (#24) (a01cc4ba)

### Fixed
- memory: improve consolidation reliability and complete persona guidance (#25) (c64aaae8)
- mcp: split inline stdio command args (81ff7380)

## [0.19.1] - 2026-11-21

### Fixed
- mcp: avoid double-prefixing plugin RPC method names (24ad863e)

## [0.19.0] - 2026-11-21

### Added
- mcp: add native MCP built-in plugin (5adedf75)

### Changed
- plugins: remove built-in search-fetch plugin (d8a1f348)

### Fixed
- sticker-meme: crop animated GIF padding, white background, remove WebM (#23) (2d71742e)

## [0.18.6] - 2026-11-21

### Fixed
- sticker-meme: honor send-tool tokens in inline markers (c91f1fe0)

## [0.18.5] - 2026-11-21

### Fixed
- workspace: use host bash mode and fix live-run thinking order (ca5b36b6)

## [0.18.4] - 2026-11-21

### Fixed
- workspace: clear finished tools per turn and cap live snapshot tool output (875ac5ad)
- server: coalesce LiveRunCache writes and deduplicate timeline tool steps (89456d73)
- cache: bound CacheStream bytes and enable SQLite incremental auto-vacuum (30c039c9)
- web: allow initial upgrade start and add pull-and-restart action (17991740)

## [0.18.3] - 2026-11-21

### Added
- web: move memories management from sidebar into plugins page (27ff8fc6)
- memory: enable proactive memory tools, keyword injection, and CRUD by id (69f7e6d4)

## [0.18.2] - 2026-11-21

### Fixed
- sticker-meme: support video/webm previews, bundle ffmpeg, and decouple telegram dry-run (59069583)

## [0.18.1] - 2026-11-21

### Fixed
- chat: respect quoted replies in implicit address detection (6974fa1e)
- chat: gate implicit direct address in idle groups (cf532eed)

## [0.18.0] - 2026-11-21

### Added
- workspace: run workspace turns on native Pi (0389fc82)
- coding: add native Pi workspace runner (7574c72d)
- workspace: render agent output as Markdown (2da0df6c)
- workspace: add Git inspector and stop action (2e2c85c1)
- tools: allocate concise model-facing tool names (9d6d861f)

### Changed
- upgrade: describe host-prepared workspace proposals (6cdd7d8d)
- describe native workspace execution without the removed plugin (00c38a7b)
- coding: remove legacy model tools and file-backed stores (0d045731)
- workspace: drop self-iteration host wiring and prompts (54cb48bf)
- remove the self-iteration plugin package (b6a6c2a2)
- workspace: inject task creation at lifecycle boundary (2bb8c5c2)

### Fixed
- upgrade: claim finalization before approving workspace changes (d7f7a1e0)
- upgrade: prepare and verify governed workspace upgrades (964a2288)
- workspace: preserve read-only legacy task mode (76554815)
- workspace: inspect native Pi context instead of chat context (d79ca03e)
- workspace: enforce coding access and keep native tools scoped (47fa925e)
- coding: isolate native Pi commands in disposable snapshots (6be32f11)
- workspace: skip chat persona resolution (0b7eed01)
- core: count cached input tokens once (c9ab9902)
- tools: reject ambiguous aliases in workspace and chat filters (955ae5a3)
- chat: follow familiar meme cues directly (aa36d1a6)

## [0.17.0] - 2026-11-21

### Added
- server: support Gemini and Jev decision models (453b6d89)

### Changed
- server: verify stored tool output is not truncated (4812f8f8)

### Fixed
- core: refresh chat context before each model request (4c20e51a)
- web: show reply decisions and complete tool output (b18e3831)

## [0.16.4] - 2026-11-21

### Fixed
- core: strip leaked think tags and unopened reasoning prefixes (#21) (9532b869)

## [0.16.3] - 2026-11-21

### Added
- server: split external sessions daily with baseline compaction (#20) (9e810d28)

## [0.16.2] - 2026-11-21

### Fixed
- sdk: forward caller abortSignal to plugin tool invocations (#19) (5fbc1084)

## [0.16.1] - 2026-11-21

### Fixed
- core: resolve input envelopes before conversation commit to avoid session deadlock (#18) (a4858ccb)

## [0.16.0] - 2026-11-21

### Added
- chat: governed IM workspace delegation, unified scheduling, and plugin runtime gate (#15) (5a86fec5)
- tools: eager chat tools, current-chat addressing, OneBot parity, and sticker ergonomics (#14) (de1e7f16)
- chat: social familiarity profiles, output humanization guards, and pre-model gating (#13) (cb3cf83a)
- memory: async semantic consolidation and cross-session awareness (#12) (6e763903)
- chat: responsive pacing, mid-turn narration, lock hygiene, and sampling/timeouts (#11) (ee768112)
- chat: stabilize system prompt, ephemeral turn context, and chat compaction (#10) (87cac858)

### Changed
- Merge pull request #16 from keiko233/fix/chat-runtime-review-hardening (3dcf2710)
- specify chat agent runtime refactor (#9) (3352f239)

## [0.15.0] - 2026-11-20

### Added
- chat: add snapshots and global restore drills (3c3d6aa0)

### Fixed
- migration: repair DSH import timestamps and review legacy data (3e47c0f8)

## [0.14.1] - 2026-11-20

### Fixed
- chat: prevent scheduler and memory data pollution (ce5f9e36)

## [0.14.0] - 2026-11-19

### Added
- coding: raise workspace agent capability ceiling (e5dcf58b)

## [0.13.2] - 2026-11-19

### Fixed
- keep tool output collapsed and enable prompt tools (6701cdf5)

## [0.13.1] - 2026-11-19

### Fixed
- deploy: retain isolated workspaces on main (f594e58a)

## [0.13.0] - 2026-11-19

### Added
- manage agent prompts from settings and tools (#6) (fb28ac01)
- workspace: expose effective git identity to coding agents (#7) (790857c9)

## [0.12.0] - 2026-11-19

### Added
- workspace: bind proposal evidence to task snapshots (#5) (0fc75340)
- workspace: add isolated exec and check targets on task snapshots (#4) (19c07d82)
- workspace: offer core coding tools and bind calls to the workspace task (#3) (47487923)

### Changed
- specify workspace agent execution refactor (#2) (99dd15cc)

## [0.11.0] - 2026-11-18

### Added
- coding: add governed host executor for sandbox-incapable hosts (d9e450ea)

### Changed
- workspace: remove graded modes and run with full authority (520893da)

### Fixed
- memory: isolate workspace sessions from chat memory (059d7afa)

## [0.10.0] - 2026-11-18

### Added
- github: replace GitHub App with gh CLI login (51e07c69)

## [0.9.5] - 2026-11-18

### Fixed
- server: close media and auth startup races (34a4e01e)
- live-run: keep the complete reasoning history (43b71186)

## [0.9.3] - 2026-11-17

### Fixed
- deploy: keep tracked files in the build context (9152b5f2)

## [0.9.2] - 2026-11-17

### Fixed
- github: name the OAuth App requirement on 404 (c23465be)
- deploy: restore tracked files in the runtime checkout (185f1b23)

## [0.9.1] - 2026-11-17

### Fixed
- git: authenticate network calls over HTTPS (5713b32b)
- server: keep the persisted log level across restarts (45f4dc47)
- github: make device-flow failures actionable (83683961)
- git-identity: accept internal email domains (9d2f6900)

## [0.9.0] - 2026-11-17

### Added
- web: add per-session model and effort controls (70816432)
- server: add model and effort defaults plus workspace overrides (ce9d4889)
- core: apply per-conversation model and thinking level (1e63dc49)
- contracts: add per-conversation model and reasoning settings (dfc2e2eb)
- repository: configurable git identity (dd1fc940)
- ops: publish releases through CI (39b4f154)

### Changed
- publish: build the WebUI before typechecking (e8651c93)
- explain conversation model and effort resolution (b5b82844)
- publish: mirror the release gate (122105e5)

### Fixed
- ci: install ripgrep and give server merges a git identity (00ec921a)

## [0.8.1] - 2026-11-18

### Added
- github: add gh-style device-flow sign-in (35af94b1)

### Fixed
- github: describe the App key as the .pem GitHub downloads (8548c1c3)

## [0.8.0] - 2026-11-17

### Added
- repository: guarded fetch, pull, and push (068cd9c6)
- github: GitHub App credentials and repository activity reads (25afac3d)
- repository: shared git client and repository read model (ce9c7038)

## [0.7.2] - 2026-11-17

### Fixed
- core: keep sender labels on single-message turns (f2c22e0b)

## [0.7.1] - 2026-11-17

- No user-visible changes.

## [0.7.0] - 2026-11-17

### Fixed
- core: preserve multimodal turn image ownership (5226e460)
- media: prefer channel bytes for inbound images (d5d6dd80)
- mentions: resolve current display names for at mentions (e4a6fc6a)

## [0.6.0] - 2026-11-17

### Added
- schedules: converge proactive tasks and stream changes (d6a7ce44)
- web: link schedules to chats and session inspector (9ff630af)
- web: add scheduled task management and navigation (5ba51b8d)
- schedules: expose RPC and model tools, converge timed hooks (51537d38)
- schedules: implement durable runner and session execution (c115ea9a)
- db: add durable schedule tables and migration (46d0e635)
- schedules: add durable schedule contracts and recurrence helpers (55108352)

### Changed
- schedules: cover auth, migration, and linked-task typing (a515ede1)

### Fixed
- schedules: retain missed runs and expose task badges (98e1459f)
- schedules: align plugin bridge, tools, and proactive fallbacks (13209b61)
- schedules: record skipped and uncertain outcomes accurately (bc06e2c1)

## [0.5.0] - 2026-11-17

### Fixed
- harden coding execution and restart recovery (705954d3)

## [0.4.0] - 2026-11-17

### Added
- tools: lazy-load chat and coding tool surfaces (e84b6284)

## [0.3.0] - 2026-11-17

### Added
- web: add settings sidebar and upgrade center (f7bbd1f3)
- self-iteration: merge upstream refs inside governed worktrees (02d8694c)
- server: add governed upstream upgrade service (859afdd4)
- contracts,db: model upstream upgrades (e5f1fb9b)

### Changed
- e2e: cover settings upgrade flow and document operations (0ffb3b40)

## [0.2.1] - 2026-11-17

### Added
- web: retheme WebUI to charcoal, warm cream, and mist (d8d29526)
- web: add draft workspace flow and coding inspector (33f94e00)
- server: start workspaces from first message and add coding tools (27eca6a5)
- contracts,db: model draft workspaces and coding agent state (d56dfae8)
- web: add Tsukaima brand assets (f1d033de)

### Changed
- web: express selected states with the mist accent (21654ac2)
- web: drive charts and log surfaces from theme tokens (5e2781dd)

### Fixed
- server: keep the vision-context assertion off the memory model call (c7c217e2)

## [0.2.0] - 2026-11-17

### Added
- release Tsukaima 0.2.0 (7f4ce277)
- server: inject prompt hooks into background turns (8d85fb21)
- server: add cross-session hook lookup (1d9bdc60)
- web: split chat and workspace surfaces (4116055e)
- server: add workspace agents, prompt hooks, and graceful updates (cf019726)
- contracts,db: add workspace sessions and runtime hooks (f452d3da)
- web: restructure shell around a vertical navigation rail (266a5f8c)

### Changed
- deploy: document FORCE_DEPS on the dependency image (f5c71995)
- deploy: prepare dependencies once instead of inside every build (ce77be51)
- deploy: keep the build cache and cut the image rewrite (1159555f)
- server: make restart completion wait deterministic (25b91171)
- server: align workspace tool visibility expectations (00a167b3)
- record chat-workspace split and prompt hook lifecycle (7e35b6c7)
- server: verify workspace tool boundaries (a2daf308)
- server: cover workspace isolation and restart hooks (22d5efff)
- add repository agent guide (8c7ce041)

### Fixed
- deploy: keep /app writable by bun for self-iteration reloads (a06ebd49)
- server: record plugin-initiated channel sends in the transcript (c6fc5d79)
- server: finish restart cleanup before completion (be111ba5)
- plugins: expose OneBot tool schemas and resolve durable conversation context (5f3422cd)
- deploy: retry upstream fetches on TLS resets (6eb7af3c)
- image: build canvas without depending on a prebuild download (597c2b34)
- deploy: pass browser trusted origins to the container (8cc33453)

## [0.1.6] - 2026-11-16

### Changed
- track the DSH memory fixture databases (39d4a713)

### Fixed
- server: route GET auth sessions before the WebUI fallback (063a4c51)
- deploy: do not require an SSH key for HTTPS forks (7ceb3770)
- deploy: recover from backup failures and allow HTTPS forks (ee43cb11)
- deploy: bound host disk growth across releases (1102ff19)

## [0.1.5] - 2026-11-16

### Added
- coding: make container worktrees usable for self-iteration (db939ea1)

### Changed
- restore the tracked DSH fixture after bun install (df19d8af)
- deploy: document the direct LAN endpoint and latest Bun (8b4ade7d)

## [0.1.4] - 2026-11-16

### Fixed
- deploy: do not shadow the newly written image tag (cb0ece38)

## [0.1.3] - 2026-11-16

### Fixed
- deploy: resolve compose host paths from TSUKAIMA_ROOT (8dfe63d4)
- deploy: honor the configured bind address during health checks (52d75720)
- deploy: keep the host compose file versioned with the repo (3e04faf6)

## [0.1.2] - 2026-11-16

### Changed
- ci: make the full check reproducible on a clean runner (50a32a31)

### Fixed
- server: gate readiness on admin authentication (81f2de89)

## [0.1.1] - 2026-11-16

### Added
- ops: add a mainline version bump command (6c2c83b1)

### Fixed
- plugins: rename builtin manifests to tsukaima.plugin.json (cb4f6d6c)
- ops: infer the deployer from the deployment branch (33d89579)
- ops: authorize the fork deploy key automatically (95059618)

## [0.1.0] - 2026-11-16

### Added
- ops: add fork-based versioned Docker deployment (f0c430c6)
- models: let plugins advertise the sidechat capability (e299516b)
- conversation: add policy defaults and context compaction controls (565ce83f)
- conversation: arbitrate interrupts with a sidechat classifier (a1ac922c)
- web,ui: compact the shell to a denser desktop layout (de1e6eb5)
- web,server: virtualize chat transcript with cursor pagination (a0eafb34)
- reply: send text and media as ordered message batches (97686d57)
- live-run: stream model calls and show the full activity chain (37b8cb49)
- server: boot plugins against their own databases (19817bc2)
- plugin-registry: run plugin migrations in per-plugin SQLite files (47a6fe34)
- sdk: declare plugin migrations by directory (801230ef)
- server: stream live runs through the KV cache (554806aa)
- sdk: expose TTL cache to plugins (28304619)
- cache: add Keyv-backed KV cache with streams and pub/sub (c2deeaae)
- onebot-napcat: send stickers as QQ native animated stickers (0289195f)
- sticker-meme: add pack accordion album grid UI and concurrent job controls (29b68919)
- sticker-meme: parallelize import and semantic pipelines with multi-job progress (5add44ad)
- self-iteration: add proposal, worktree, deployment, tool, and RPC logging (a93cce82)
- sticker-meme: add sticker selection, learning, import, and output logging (32e39ede)
- proactive-scheduler: add gate, tick, tool, and RPC logging (93718cec)
- search-fetch: add search engine, fetch, cache, and governor logging (2667b29a)
- onebot-napcat: add channel, protocol, adapter, and action logging with token redaction (ae8de16f)
- openai-compatible: add model port, discovery, and media endpoint logging (0feff1ec)
- memory: add trace and debug logging to memory plugin tools (e00c2a5b)
- server,web,docs: support trace logs, 5000-line buffer, daily file logs, and service diagnostics (8a26b431)
- contracts,core,sdk,plugin-registry: add trace log level, CoreLogger, and plugin logger child scopes (9fb35b86)
- sticker-meme,web: add Telegram import, model selection, and progress UI (35dda7b3)
- sticker-meme: support Telegram import, semantic preprocessing, and progress tracking (60f3ef31)
- sdk,server: add multimodal model completion support for plugins (cc706950)
- web,server,core: add multi-tab session inspector sidebar with commands and split rules (0f389c37)
- web,server,core: add Claude Code style context sidebar per session (877e9a00)
- migration: recover archived QQ chat history and sent messages (d5bbd7c4)
- migration: import the live DSH v4 shape end to end (3875a502)
- webui: keep each agent step viewable after the reply lands (97e86798)
- webui: show live agent activity while a reply streams (b8e0af54)
- plugins: translate and explain every config field in the OneBot panel (11e6873c)
- migration: add offline DSH v4 snapshot, parsers, mappers, verify smoke suite, and backup restore rollback (fb458302)
- coding: add self-iteration plugin, coding tasks/deployments, worktree edit policy, and supervised reload (16af702d)
- plugins: add proactive-scheduler plugin, shared conversation lock, and host background turns (38c498bd)
- plugins: add search-fetch plugin with multi-provider routing, SSRF-hardened fetch, cache, and UI (4f95b13f)
- plugins: add sticker-meme plugin, media bridge, send tokens, and OneBot media delivery (0f7c22c6)
- server: add tiered memory lifecycle, hybrid retrieval, policy-gated tools, and review UI (c68dd26c)
- plugins: mature plugin host with migrations, tasks, capabilities, and worker isolation (49970a14)
- core: add conversation policy engine, lurk suppression, and humanlike pacing (a90764fa)
- onebot: achieve NapCat operational parity (03dff72a)
- migration: add DSH baseline audit CLI and fixture (f889977a)
- openai-compatible: manage discovered multi-model catalog (b8ab47e8)
- core: support reasoning and image model inputs (6fc6c21f)
- sdk: expose plugin model catalog (6bad6449)
- web: add terminal-style log dock (46665417)
- ui: expand button variants and add icon button (e6c225bb)
- plugins: add plugin workbench, status channel, and sdk ui (f419a10c)
- plugins: add model providers, plugin rpc, and generic config UI (48f712be)
- auth: replace in-house admin auth with Better Auth (664b0ede)
- expose plugin tools to the model and stream live WebUI events (6405272f)
- close the reply loop, publish oRPC contracts, add auth and memory context (d8c391e6)
- plugins: extract the OneBot channel into plugins/onebot-napcat (144ada3f)
- plugins: add host seam for built-in plugin extraction (50c67559)
- logging: add tracing logger and live web log viewer (6e14c7f0)
- web: add animated toast infrastructure (74179b27)
- web: fetch and select provider models (9ad59f4d)
- web: add interface language setting (0d348c01)
- build messaging webui shell and sidebar workflows (e9abe564)
- model chat objects and receiving sessions (b4c1d1ae)
- move model provider config into settings (0bf397ee)
- surface model usage in diagnostics (53f68c76)
- add Bun worker plugin isolation (8c4b51f6)
- persist coding approvals and proposals (ecb327e4)
- wire webui admin pages to runtime data (76c81ef5)
- add runtime settings patch and startup logs (b82d5c54)
- add typed oRPC client for webui (dbc08708)
- persist runtime settings and real provider config (fd6de22c)
- scaffold webui with beui and paraglide (c7703924)
- add operations tooling and plugin persistence (a05a36af)
- wire server runtime and admin rpc (480ed5d2)
- add durability chaos and stability drills (94454b78)
- implement onebot websocket channel (0a2129fd)
- add plugin sdk and registry scaffold (a2e0e729)
- add model routing and openai-compatible provider (53465eba)
- implement durable conversation host and fake model (c2fa0d2d)
- implement DSH migration kit (b495212a)
- implement coding self-iteration toolkit (27e77064)
- scaffold phase 1 runtime framework (0672ff22)

### Changed
- document per-plugin databases and migration folders (288fcb3f)
- plugins: move plugin SQL into migrations folders (3993add6)
- architecture: document the KV cache and plugin cache surface (a2640a06)
- sticker-meme: document decoupled import/semantic pools and multi-job progress (b278c001)
- sticker-meme: cover concurrent pipelines, deferred semantics, and panel UI (4d1427a2)
- sticker-meme: update spec and project state for Telegram import (e22d5ce6)
- add and align DSH parity implementation specs (83c0b30a)
- web: remove plugin-era settings and policies (d5ccc59e)
- plugins: record the host surfaces and remaining migration gaps (b5fa858f)
- rpc: declare audited admin mutations in the contract (caa45f34)
- channels: remove OneBot-specific host assumptions (422856e9)
- plugins: fold OneBot protocol into its plugin (b4bb1a36)
- record the implementation review and sync the architecture records (0f1899e1)
- plugins: record the plugin host seam and OneBot extraction (ca913e86)
- web: center toasts at bottom of screen (9073a319)
- web: toast request actions (441b200e)
- web: toast chat object and session actions (f56ab75e)
- web: toast message send results (599c9655)
- web: use toasts for system page feedback (5eaba3a8)
- record webui implementation status (454203a6)
- record completed implementation status (bf0c491a)
- add workspace check workflow (88964332)
- format generated route tree (a1687a49)
- format generated route tree (b5e5235e)
- move web assets under src and simplify locales (0f933d93)
- record phase implementation state (7e5d8554)
- apply oxfmt formatting (7297ea4b)
- update phase 1 scaffold status (76144296)
- evaluate Cordis and Pi plugin frameworks (a689a4fb)
- add startup migration lifecycle (a3e70a97)
- expand implementation-ready architecture (9a9da958)
- Add Tsukaima Chatbot architecture and DSH migration plan (f8195990)

### Fixed
- openai-compatible: restore the model catalog panel (5ce69e21)
- onebot: keep at mentions inline instead of eating them (f674906c)
- settings: list sidechat models in a dropdown (19e1ffe6)
- chats: rank latest message in SQLite to stop list 500s (223f50b1)
- sticker-meme: delete packs and stickers from the pack row (6c1f339e)
- reply: send a media reply as one QQ bubble (8a51ad98)
- reply: keep delivering remaining chunks after a failed send (6e63fde8)
- plugin-registry: repair legacy migration version labels (63fbb2ed)
- sticker-meme: make sticker names and multi-term queries searchable (46e8a14c)
- core,server,migration: hot-swap model providers and align migrated OneBot ids (4869b39d)
- server: give imported conversations durable ids on startup (7f241f8b)
- migration: read captured snapshots safely and decompress zstd sessions (97ba8a42)
- webui: keep tool call rows in bounds and expandable into a card (c8eb07df)
- media: hydrate inbound images before durable append and detect vision modalities (b9428c62)
- media: store inbound images so the WebUI and the model can see them (c8bb3153)
- server: log inbound channel failures instead of swallowing them (db31eb57)
- server: order the timeline by the local clock, not the platform clock (1ab29e97)
- onebot: fall back to nickname for empty NapCat cards (fa1d2d58)
- server: bind exclusive port with reusePort false to prevent silent split-brain pending requests (cbcef035)
- sdk: pass parameters through Paraglide i18n (847bf381)
- web: resolve API URLs against the page origin (8fcc4a0d)
- auth: resolve client IPs and trust the Vite origin (0de61bff)
- web: add plugin config form translations (4781a661)
- vite: ensure clearScreen is set to false (7bc6c31e)
- plugins: return the WebUI plugin row shape from the host registry (626ecd7f)
- server: exit after graceful shutdown (19874f44)
- onebot: reconnect when channel settings change (2cf8787d)
- reuse durable conversations for channel messages (846a6ad5)
- restore full workspace typecheck (251f8144)
