# Production runbook

This runbook is the operator-facing companion to the architecture documents. It covers the
deployment-readiness items: prerequisites, secret configuration, NapCat connectivity,
health checks, the offline DSH migration workflow, scheduled backup/restore drills, and supervised
deployment reload recovery.

Related documents:

- [Docker deployment](deployment.md)
- [Privacy and synthetic data](privacy.md)
- [Realtime Co-Pilot operations](realtime-copilot.md)
- [Startup lifecycle](../architecture/startup-lifecycle.md)
- [DSH migration](../migration/dsh.md) and [Migration Kit](../migration/migration-kit.md)
- [Quality gates](quality.md)
- [Project state](../project-state.md)

## 1. Deployment prerequisites

Production deployment is image-based and environment-driven. Any clone or fork can deploy a
committed branch after increasing `VERSION` with strict SemVer. Follow
[deployment.md](deployment.md) for the host bootstrap, version policy, data-copy, and rollback
workflow. The build command below is the direct source-checkout equivalent of the container
entrypoint.

| Requirement | Notes |
| --- | --- |
| Bun latest | Runtime for the server, plugins, and tools; the image uses `oven/bun:latest`. |
| Single writer process | Only one server may open `domain.sqlite` and `durable.sqlite` for writes. |
| Writable data directory | `TSUKAIMA_DATA_DIR` holds both databases, `blobs/`, `skills/`, `mcp/` (`mcp/bin/` and per-server dirs), `files/` (pictures and documents administrators let the bot open), plugin DBs, worktrees, and drill output. |
| Reverse proxy (recommended) | Terminate TLS, forward `/api`, `/rpc`, `/events`, and the WebUI. List it in `TSUKAIMA_TRUSTED_PROXIES`. |
| NapCat instance | OneBot v11 WebSocket server; see [NapCat setup](#3-napcat-websocket-setup). |
| Chromium (E2E only) | `bunx playwright install chromium` for `bun run test:e2e`. |

Build and start:

```sh
bun install --frozen-lockfile
bun run --filter '@tsukaima/web' build
NODE_ENV=production bun run --filter '@tsukaima/server' start
```

The server binds `TSUKAIMA_HOST:TSUKAIMA_PORT` (default `127.0.0.1:7420`) and the built WebUI is served
from the same origin behind the proxy.

## 2. Secrets and environment configuration

Secrets never enter Git, logs, prompts, reports, or exported bundles. Configure them through the
process environment or the plugin settings panel; the API only ever returns `secretsSet` flags.

Required for a production boot:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV=production` | Enables the production secret requirement and secure defaults. |
| `TSUKAIMA_AUTH_SECRET` (or `BETTER_AUTH_SECRET`) | At least 32 characters; required in production. |
| `TSUKAIMA_PUBLIC_URL` | Exact public HTTPS origin used by Better Auth. |
| `TSUKAIMA_ADMIN_USERNAME`, `TSUKAIMA_ADMIN_PASSWORD` | First-run administrator bootstrap (password ≥ 8 chars). Keep them available until the first successful boot after upgrade. |
| `TSUKAIMA_DATA_DIR` | Absolute path to the persistent data directory. |

Recommended:

| Variable | Purpose |
| --- | --- |
| `TSUKAIMA_HOST`, `TSUKAIMA_PORT` | Bind address and port. |
| `TSUKAIMA_WEB_ORIGIN`, `TSUKAIMA_TRUSTED_ORIGINS` | Browser origins accepted by Better Auth. |
| `TSUKAIMA_TRUSTED_PROXIES` | Reverse proxies whose forwarded client IP headers may be trusted. |
| `TSUKAIMA_MEDIA_FETCH_ALLOWED_HOSTS` | Comma-separated hosts allowed to resolve privately for inbound channel media (for example `127.0.0.1` when NapCat runs beside the server). Empty by default: every inbound media URL must be public. Where DNS answers with proxy fake-IPs (`198.18.0.0/15`), list the CDN hosts too; QQ avatar reads need `q1.qlogo.cn,p.qlogo.cn`. |
| `TSUKAIMA_AUTH_SECURE_COOKIES` | Defaults to `true` when `TSUKAIMA_PUBLIC_URL` is HTTPS. |
| `TSUKAIMA_LOG_LEVEL` | `trace`, `debug`, `info`, `warn`, or `error` (default for a fresh install; a saved DB runtime setting wins across restarts). |
| `TSUKAIMA_LOG_BUFFER_CAPACITY` | In-memory log ring buffer size (default `5000`). |
| `TSUKAIMA_LOG_FILE_ENABLED` | Set to `false` to disable daily date-chunked file logs (enabled by default). |
| `TSUKAIMA_LOG_DIR` | Directory for `tsukaima-YYYY-MM-DD.log` files (default `<data>/logs`). |
| `TSUKAIMA_LOG_RETENTION_DAYS` | Optional number of days to keep daily log files. |
| `TSUKAIMA_HARNESS_HISTORY_RETENTION_INTERVAL_MS` | Harness history cleanup cadence (default `21600000`, `0` disables). |
| `TSUKAIMA_HARNESS_HISTORY_RETENTION_INITIAL_DELAY_MS` | Delay before the first cleanup pass (default `300000`). |
| `TSUKAIMA_DB_CACHE_SIZE_KB` | SQLite page cache budget in KiB (default `16384`, clamped to `2048..2097152`). |
| `TSUKAIMA_DB_MMAP_SIZE_BYTES` | SQLite `mmap_size` cap in bytes for file databases (default `33554432`, `0` disables). |
| `TSUKAIMA_DB_TEMP_STORE` | SQLite `temp_store` mode: `DEFAULT` (default), `FILE`, or `MEMORY`. |
| `TSUKAIMA_BUN_SMOL` | Container entrypoint opt-in (`1`) for `bun --smol` on low-RAM hosts (default `0`). |
| `TSUKAIMA_BACKUP_DRILL_INTERVAL_MS` | Optional scheduled backup drill cadence; unset/`0` disables it. |
| `TSUKAIMA_BACKUP_DRILL_ROOT` | Optional drill output root (default `<data>/backup-drills`). |

Plugin-owned secrets use the manifest `configEnv` fallbacks, for example
`TSUKAIMA_ONEBOT_ACCESS_TOKEN` and `TSUKAIMA_OPENAI_API_KEY`. Prefer storing them in the plugin panel so
they live in the domain database rather than the process environment.

Rotation: change the value in the plugin panel or environment, restart the server when a provider
secret changes, and confirm `bun run check:secrets` still passes before committing.

### Optional: web search for chat turns

There is no built-in web lookup plugin. Give chat turns a web search capability by adding a
search-capable MCP server through the `mcp` plugin; its tools are then offered to the model
alongside the other chat tools.

Deployments upgrading from a release that shipped the `web-lookup` plugin may still have
`plugin-config:web-lookup`, `plugin-enabled:web-lookup`, and `plugin_install_states` rows in the
domain database. Startup ignores them: unknown plugin ids are never read, so those rows are inert
and can be deleted at the operator's convenience.

## 3. NapCat WebSocket setup

Tsukaima connects **outbound** to NapCat's OneBot v11 WebSocket server.

1. In NapCat, enable the WebSocket server (forward mode) and choose a port, for example `3001`.
2. Set an access token. Tsukaima sends it as `Authorization: Bearer <token>`.
3. Restrict network reachability so only the Tsukaima host can connect.
4. Configure the `onebot-napcat` plugin (or `TSUKAIMA_ONEBOT_WS_URL` /
   `TSUKAIMA_ONEBOT_ACCESS_TOKEN` fallbacks):

```json
{
	"mode": "forward",
	"wsUrl": "ws://<napcat-host>:3001",
	"accessToken": "<secret>",
	"botAccountId": "<qq-account>"
}
```

Reverse mode (`mode: "reverse"`, `host`/`port`) is also supported when NapCat must dial Tsukaima.

Verification:

- `GET /healthz` reports `ready`; `GET /readyz` returns `204`.
- The Plugins page shows `onebot-napcat` as healthy with an increasing `Events` metric.
- Runtime logs show `OneBot channel started` and no reconnect storm.
- Reconnecting from the plugin panel restarts only the channel, not the process.

## 4. Health and readiness endpoints

| Endpoint | Success | Failure | Meaning |
| --- | --- | --- | --- |
| `GET /healthz` | `200` | `503` for `failed`/`maintenance` | JSON lifecycle snapshot (`state`, `stage`, `startedAtMs`, optional `reason`). |
| `GET /readyz` | `204` | `503` | Ready for traffic: storage, migrations, plugins, scheduler, and channels are up. |

```sh
curl -fsS http://127.0.0.1:7420/healthz
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7420/readyz
```

`/healthz` may answer `200` while the process is still `starting`; gate traffic on `/readyz`.
Both `/rpc/*` and `/events/*` require the Better Auth admin session cookie.

## 5. Offline DSH snapshot → dry-run → import → verify → rollback

The Migration Kit is offline for structural steps. Host/project/container values come only from
flags or environment variables; nothing is hard-coded.

```sh
# 1. Read-only snapshot (local copies or a remote target via flags/env)
bun tools/migration/src/cli.ts snapshot \
  --source /path/to/dsh-home --source /path/to/dsh-workspace \
  --output /srv/tsukaima-migration/snapshot

# 2. Inventory and normalization report
bun tools/migration/src/cli.ts inspect --source /srv/tsukaima-migration/snapshot

# 3. Mandatory dry run against the real target database
bun tools/migration/src/cli.ts dry-run \
  --source /srv/tsukaima-migration/snapshot \
  --target sqlite:/srv/tsukaima/data/domain.sqlite \
  --plan /srv/tsukaima-migration/plan.json

# 4. Import using the reviewed dry-run plan (creates the pre-import backup first)
bun tools/migration/src/cli.ts import \
  --source /srv/tsukaima-migration/snapshot \
  --target sqlite:/srv/tsukaima/data/domain.sqlite \
  --plan /srv/tsukaima-migration/plan.json \
  --backup-dir /srv/tsukaima/data/migration-backups

# 5. Verify counts, hashes, references, and the fake-model smoke turn
bun tools/migration/src/cli.ts verify \
  --source /srv/tsukaima-migration/snapshot \
  --target sqlite:/srv/tsukaima/data/domain.sqlite

# 6. Roll back a specific run if verification fails
bun tools/migration/src/cli.ts rollback \
  --target sqlite:/srv/tsukaima/data/domain.sqlite \
  --run-id <run-id> \
  --backup-dir /srv/tsukaima/data/migration-backups
```

Rules:

- Run `dry-run` before every `import`; import refuses a different snapshot once one is recorded.
- Stop the server before rollback. `restorePreImportBackup` is authoritative and removes partial media.
- Reports are secret-free by default. Never enable content samples on a shared machine.
- After import, open a few conversations read-only in the WebUI and confirm persona/memory/sticker
  counts before enabling live NapCat traffic.

## 6. Scheduled backup and restore drills

### Recovering from proactive polling and shared memory pollution

```sh
bun tools/ops/clean-chat-data.ts --plan "$TSUKAIMA_DATA_DIR"
bun tools/ops/clean-chat-data.ts --apply-to-copy "$TSUKAIMA_STAGING_DIR"
bun tools/ops/clean-chat-data.ts --plan "$TSUKAIMA_STAGING_DIR"
```

- `--plan` opens both databases read-only and returns aggregate counts. Rehearse on private
  copies made with SQLite’s online backup API or CLI `.backup`. The rehearsal copies of
  `domain.sqlite` and `plugins/proactive_scheduler.sqlite` may be taken at different times
  while the writer runs. Use those copies for rehearsal only.
- For cutover, stop the writer gracefully and make a fresh consistent backup of the data
  directory, including plugin databases, durable storage, and media. Verify and preserve
  the original backup on a separate volume. Use a second copy as the cleanup input.
  Budget space for the staging files, SQLite's journal or WAL, and temporary compaction files.
- The cleanup deletes routine taskless polling skips and the corresponding denied audit
  rows. It moves unreviewed automatically extracted group memories back into their original
  conversation as pending and revokes the rest of the matched global memories. It preserves memory contents,
  migration history, scheduled work, deliveries, and failure records.
- Apply runs integrity checks, compacts the two edited databases, and writes an aggregate
  maintenance audit in the domain database. Check that a second plan reports zero matches.
  If either file fails, discard the staging pair and rerun from fresh copies. The two
  databases do not share a transaction.
- Promote the validated pair while the writer is stopped. Replace each complete SQLite
  file set, handling any old WAL and SHM sidecars with the originals. Preserve file
  ownership and permissions. Keep the writer stopped if either replacement fails, and
  restore the original pair before retrying. Start a release containing the polling and
  extraction fixes so the old write pattern cannot resume.
- Verify health, check that the polling skip count stays flat across several ticks, and
  confirm that explicit reminders still run. Compare direct replies, group participation,
  persona style, and memory hits with representative DSH scenarios using the same model.
  Review pending memories in the admin UI before approving them for local recall.

The drill snapshots `domain.sqlite`, `durable.sqlite`, and the `blobs/` directory after
`PRAGMA wal_checkpoint(FULL)`, verifies the manifest hashes, restores into an isolated staging
directory, runs `PRAGMA integrity_check` on both databases, and compares blob SHA-256 hashes and file
counts. The JSON report contains only logical names, counts, hashes, and integrity results.

Manual run:

```sh
bun run ops:backup-drill -- --data-dir /srv/tsukaima/data
# or
bun tools/ops/backup-drill.ts --data-dir /srv/tsukaima/data --keep-staging
```

Outputs:

- `<data>/backup-drills/backups/<runId>/` — manifest and copied files.
- `<data>/backup-drills/reports/<runId>-drill.json` — secret-free drill report.

Exit code `0` means the drill passed; `1` means it failed and the report names the reason.

Scheduling: set `TSUKAIMA_BACKUP_DRILL_INTERVAL_MS` (milliseconds) to run drills on a fixed interval.
The scheduler is disabled by default and in tests, skips an overlapping interval instead of queuing,
and can also be triggered explicitly through `lifecycle.runBackupDrill()`. A failed drill is logged
at `warn` with the report path; alert on it.

Restore for real (not a drill):

1. Stop the server.
2. Copy `<runId>/manifest.json` and the recorded files back over the data directory, or call
   `restorePreImportBackup` from a script after verifying the manifest.
3. Start the server and check `/readyz`.
4. Keep the previous data directory until the next successful drill.

## 7. Self-iteration supervised reload and recovery

Self-iteration is disabled for ordinary conversations. Grant the `coding` capability through the
conversation policy before any coding tool is offered, and review every proposal/approval.

Deployment flow:

1. The model creates a task and a proposal in a worktree.
2. The WebUI shows the diff, tests/builds, risk, rollback notes, and approval cards.
3. An administrator approves; the deployment runs the pre-health check, reload, then the post-health
   check. A failed post-check automatically rolls back.
4. `autoApply` stays off unless explicitly enabled.

Recovery after a failed or interrupted reload:

1. Check `GET /healthz`; a `failed`/`maintenance` state or a missing `/readyz` means traffic must stop.
2. Read the deployment record (pre-check, reload, post-check, rollback) in the deployment history.
3. If a rollback was recorded, confirm the server is running the previous revision, then verify
   `/readyz` and a read-only conversation before resuming traffic.
4. If no rollback was recorded, redeploy the last known-good revision from its proposal, or restore
   the pre-deployment backup and restart.
5. Write down the incident, the failed revision, and the recovery action in the audit trail.

Never let a model invoke maintenance verbs directly; only the WebUI approval path may deploy or roll
back.

## 8. Deployment verification checklist

Run before every cutover:

```sh
bun run check:version
bun run check:secrets
bun --filter '@tsukaima/web' check:i18n
bun --filter '@tsukaima/web' lint:i18n
bun --filter '@tsukaima/web' build
bun run check
bun run test:e2e
bun run ops:backup-drill -- --data-dir "$TSUKAIMA_DATA_DIR"
```

Then confirm `/healthz` and `/readyz`, open a local WebUI chat, and send one supervised message
through the connected NapCat channel.

## 9. Harness history retention and manual cleanup

Harness history compaction runs automatically inside the server for inactive logs. A log is
eligible only when its snapshot parses with a supported `snapshot_version` and `snapshot_seq` is
within `[first_seq - 1, head_seq]`. The pass deletes entries at or before the snapshot, rewrites
`first_seq` to `snapshot_seq + 1`, and strips oversized inline media from the snapshot and later
entries. Logs that are deleted, leased, woken, or have pending offers are skipped while the
server is running.

Operational checks:

```sh
# Disable automatic retention: set TSUKAIMA_HARNESS_HISTORY_RETENTION_INTERVAL_MS=0 and restart.
# Dry-run against a copy of domain.sqlite (never the live writer path):
bun tools/ops/compact-harness-history.ts --db /path/to/domain.sqlite --json --top 20
# Apply on a stopped server or a verified copy:
bun tools/ops/compact-harness-history.ts --db /path/to/domain.sqlite --apply --vacuum --require-snapshot --skip-active
```

For an in-place production pass, stop the writer, preserve a consistent copy of `domain.sqlite`
plus its WAL/SHM sidecars on separate storage, and pass `--allow-in-place` explicitly. Re-run
`PRAGMA integrity_check` and `PRAGMA wal_checkpoint(TRUNCATE)` before starting the server. The
daily file-log policy remains independent: set `TSUKAIMA_LOG_RETENTION_DAYS` to remove
`tsukaima-YYYY-MM-DD.log` files older than the requested window.

### Expired media

The media store deletes a file only when its row has an `expires_at` in the past. Copies made by
reading a local file expire seven days after the last read; uploads, chat media, and generated
media have no expiry and are never deleted. A pass runs ten minutes after startup and then once a
day. It first scans the domain and plugin databases, and an expired file that a message, sticker,
memory, or setting still uses is kept permanently. Each deleting pass writes a `media.expire` audit
entry.

## 10. Chat snapshots and aggregate recovery drills

### Admin chat snapshots (per-chat logical checkpoint)

Each ordinary chat (private, group, WebUI) can be checkpointed and restored through the admin RPC:

- `admin/chatSnapshot/create` — capture transcript pointers, bounded recent excerpts, and active
  conversation-memory text and status. Durable entry IDs record what existed at capture time.
- `admin/chatSnapshot/preview` — every block condition at once (`run_active`,
  `delivery_pending`, `unsupported_kind`, `already_applied`, `conversation_missing`,
  `snapshot_missing`, `host_unavailable`, `context_changed`), other memory scopes, and the
  restore strategy.
- `admin/chatSnapshot/apply` — fenced re-check, an automatic undo checkpoint, conversation-memory
  reconciliation, then a durable context rebuild through the host's reset-with-handoff semantics.
- `admin/chatSnapshot/list` / `admin/chatSnapshot/get` — checkpoint history.

Behavior contract:

- The visible transcript remains intact. The model continues from a bounded historical excerpt,
  the checkpoint's recent-message window, and messages ingested after apply. The host resets its
  context without replaying durable entries or re-queuing old submissions, hooks, or deliveries.
- Workspace and other execution-surface conversations are rejected (`unsupported_kind`).
- A conversation with a running generation, queued/placed submissions, or pending/uncertain
  outbound delivery is fenced (`run_active`, `delivery_pending`). Previews become applicable
  again once the state settles.
- Global, user, persona, and project memories are never mutated by an apply. They appear in the
  preview as `quarantinedSharedMemories` — an explicit, separately previewed scope; moving them
  requires a separate approved change, not a chat restore.
- Every apply captures an undo checkpoint first, and both the create and apply are audited
  (`chat-snapshot.create`, `chat-snapshot.apply`).

### Aggregate global snapshot drill

The scheduled drill (section 6) proves per-file consistency of `domain.sqlite`,
`durable.sqlite`, and blobs, but not whole-data consistency. The aggregate drill extends it:

```sh
bun tools/ops/backup-drill.ts --global --data-dir "$TSUKAIMA_DATA_DIR"
# verification only (no cutover rehearsal):
bun tools/ops/backup-drill.ts --global --dry-run --data-dir "$TSUKAIMA_DATA_DIR"
```

For each run it captures one immutable generation under `<root>/generations/<runId>/` containing:

- `domain.sqlite`, `durable.sqlite`, `cache.sqlite` when present, and SQLite files in `plugins/`;
- every file under `blobs/`;
- a checksummed, versioned `manifest.json` (logical names, sizes, SHA-256, aggregate hash).

Verification, all against the captured generation (never the live files):

1. Manifest re-verification: every recorded hash recomputed; any extra or missing file fails.
2. `PRAGMA integrity_check` and `PRAGMA foreign_key_check` on every captured store.
3. Cross-store consistency: every numeric `conversations.durable_conversation_id` must exist in
   the durable store's conversations, and every `media` row must have its blob file. A missing
   Tsukaima table is reported as skipped (non-Tsukaima stores); any other failure fails the run.
4. Cutover rehearsal (unless `--dry-run`): a recovery journal with the rollback plan is written
   to `<root>/reports/<runId>-recovery-journal.json`, a `current-generation` pointer is swapped,
   and the swap is rolled back to prove the plan is executable.

Exit code `0` requires all four gates. The report contains only logical names, counts, hashes,
and check results. For a real restore, stop the runtime writers first or supply a `stopWriters`
hook when driving the drill programmatically. Overlay the verified stores and blobs on a staged
copy of the data directory. Check scheduled work and pending deliveries before starting the
runtime. Keep the original data directory for rollback. Worktrees and other operational files
require a separate full-directory backup.

### DSH recovery decision tree

Immediate recovery from a DSH failure chooses exactly one path, in this order:

1. **Verified post-import snapshot** — if a Tsukaima snapshot taken after the last import
   verifies with `--global` (all stores, cross-store, manifest), restore it. This is the only
   path that returns to baseline quality without re-importing.
2. **Rebuild from the original DSH export** — if no qualifying snapshot exists, re-run the
   offline pipeline (section 5) against the verified original DSH export with the current
   migration fixes. Expect a full import, not an incremental patch.
3. **Rehearsed cleanup on an isolated copy** — if neither artifact is available, rehearse
   `clean-chat-data` on staging copies and promote only after a zero-match re-plan. This
   cleans pollution but does **not** restore lost data; record in the audit that the outcome is
   "cleaned", not "restored".

Cutover gating is identical for all three paths: stop the writer, promote only verified files,
keep the pre-change copy until health checks pass, and never let a restore re-send outbound
messages. The committed DSH baseline fixture is synthetic and is never used as production
recovery data; if no production artifact was captured before the incident, path 3 is the only
safe option.
