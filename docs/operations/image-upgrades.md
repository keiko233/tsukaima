# Published images and the two upgrade modes

CI publishes a multi-architecture image (`linux/amd64`, `linux/arm64`) to GHCR for every release.
A deployment picks **one** of two upgrade modes with `TSUKAIMA_UPGRADE_MODE`.

| | `source` (default) — in-container upgrade | `image` — upstream only |
| --- | --- | --- |
| For | Deployments that carry local commits or let the agent change its own code | Deployments that run upstream as released |
| What upgrades | The git checkout in `/app` is merged with upstream, dependencies reinstalled, WebUI rebuilt, process restarted | The container is replaced by the newer published image |
| Source of truth | The checkout (`VERSION` file, `git`) | The image tag |
| Survives `docker compose up` recreating the container | No — the container's writable layer is lost, so source changes made after the image was built disappear | Yes — nothing lives outside the image and `/data` |
| Local changes | Supported (governed workspace, proposal, finalize) | Not applicable; there is no checkout to change |
| Needs the Docker socket | No | Only the optional `updater` sidecar, never the app |
| Setting | `TSUKAIMA_UPGRADE_MODE=source` | `TSUKAIMA_UPGRADE_MODE=image` |

Pick one mode per deployment. Do not mix them: a `source` deployment that later switches to
`image` loses every in-container change the next time its container is recreated.

Both modes are driven from **Settings → Upgrades**; the card shows which mode is active.

## 1. The published image

Tags written by `.github/workflows/image.yml` on each release:

| Tag | Meaning |
| --- | --- |
| `X.Y.Z` | Exactly that release. Pin this. |
| `X.Y`, `X` | Moving tags for the newest patch/minor (stable releases only) |
| `latest` | Newest stable release |
| `sha-<12 hex>` | The exact commit |
| `edge` | Only from a manual dispatch; not a release |
| `buildcache-<arch>` | BuildKit cache, never run it |

A prerelease (`X.Y.Z-rc.1`) gets its own tag only; it never moves `latest`, `X.Y`, or `X`.

The release workflow publishes the image **after** the version is tagged and **before** anything
reads it as installable: the `image` upgrade mode treats a bare SemVer tag in the registry as
"this release can be installed", so a version is never offered before its image exists.

The same image serves both modes. It contains a depth-1 `.git` on the tracked branch (no
credentials) so `source` mode works unchanged, and bakes `TSUKAIMA_IMAGE_REPOSITORY` and
`TSUKAIMA_COMMIT` so `image` mode needs no configuration beyond the mode itself.

### One-time repository setup

1. Settings → Actions → General → Workflow permissions: allow GitHub Actions to create the package
   (the workflow requests `packages: write` itself).
2. After the first release, open the new `tsukaima` and `tsukaima-updater` packages and set
   visibility to **public** if users should pull anonymously. The upgrade check reads tags
   anonymously, so a private package makes `image` mode report `registry_unreachable`.
3. Arm64 builds run on `ubuntu-24.04-arm`, which is free for public repositories. For a private
   repository without arm runners, drop the arm64 matrix entry.

Forks can run the **image** workflow by hand (Actions → image → Run workflow) to publish an `edge`
image to their own GHCR namespace. They still cannot publish releases.

## 2. Why CI is fast

| Cost | How it is avoided |
| --- | --- |
| arm64 under QEMU (5–10× slower) | Native arm64 runner; both architectures build in parallel and are merged into one manifest list |
| `bun install` + native `canvas` build | Only dependency-bearing manifest fields and `bun.lock` enter the dependency cache; release-managed `package.json` versions are stripped, so a routine version bump does not rebuild `node_modules` |
| apt, `gh`, `uv` downloads | Their layer sits above the source and is rebuilt only when the Dockerfile changes |
| Cold runners | Registry-backed BuildKit cache (`mode=max`, zstd), one cache per architecture |
| Re-uploading 700 MB `node_modules` | The layer is content-addressed, so a code-only release pushes only the source layer |
| Pulling it on the host | Same reason: an upgrade downloads only the changed source layer (tens of megabytes), not the full image |
| Duplicate checks | The publish workflow already ran `bun run check`; the image job only builds |
| Updater sidecar | A COPY-only image, built for both architectures without emulation |

Pull requests that touch the Dockerfile, `.dockerignore`, `ops/image/`, or the image workflow build
the amd64 image without pushing, so a broken Dockerfile is caught before a release. Ordinary PRs,
including dependency bumps, build nothing; a lockfile problem surfaces in the release build, which
can be re-run from Actions → image → Run workflow.

A warm release build rebuilds the source layer and the WebUI; a cold one (changed lockfile or
Dockerfile) also reinstalls dependencies and is bounded by the slowest architecture, not their sum.

## 3. `source` mode: upgrade inside the container

Unchanged. The card fetches the configured remote (`TSUKAIMA_UPGRADE_REMOTE`, default `origin`),
fast-forwards a clean checkout, or prepares a governed workspace when there are local commits; the
runtime then reinstalls dependencies, rebuilds the WebUI, and restarts. See
[Deployment §8](deployment.md#8-upstream-upgrades-from-settings).

You can run the published image this way (no local build needed): use `ops/image/compose.yaml` and
set `TSUKAIMA_UPGRADE_MODE=source` in its `.env`. Leave the `updater` profile off.

The image's `origin` is the public GitHub URL of the repository CI built from. A private
repository needs the GitHub CLI login described in the deployment guide.

## 4. `image` mode: upstream only

```text
Settings → Upgrades ──check──▶ registry tags (anonymous)   newest stable SemVer tag > running VERSION?
        │
      Start upgrade
        │  writes <data>/updater/request.json  {id, targetVersion}
        ▼
   updater sidecar ── pull ─▶ stop ─▶ back up data ─▶ recreate ─▶ wait healthy ─▶ done
        │                                                    └─ unhealthy ─▶ roll back
        └──── writes <data>/updater/status.json, heartbeat ◀── app reads it back
```

### Deploy

```sh
mkdir -p /opt/tsukaima/secrets && cd /opt/tsukaima
cp <repo>/ops/image/compose.yaml compose.yaml
cp <repo>/ops/image/.env.example .env                    # fill in repo, tag, public URL
cp <repo>/ops/deploy/runtime.env.example secrets/runtime.env && chmod 600 secrets/runtime.env
docker compose up -d
```

Only `compose.yaml`, `.env`, and `secrets/runtime.env` are needed; there is no checkout. Enable the
sidecar by uncommenting `COMPOSE_PROFILES=updater` in `.env`.

### What the app does

- **Check** compares the running `VERSION` with the registry's bare SemVer tags. Prereleases are
  ignored unless the running version is itself a prerelease. It never offers a downgrade. Results
  are cached for a minute.
- **Start** is refused (`image_updater_not_running`) when the updater has no fresh heartbeat; the
  card then says an update exists but nobody can apply it. This is deliberate: a request nobody
  consumes would only hang.
- **Settle.** The upgrade row stays `running` → `restarting` while the updater reports progress. The
  replaced container, booting at the target version, marks it `completed`. A rolled-back or failed
  update is marked `failed` with the updater's message. An update with no sign of life for 20
  minutes is marked `failed` and its unconsumed request is withdrawn.
- There is no "merge and restart" step in this mode; nothing is reviewed or merged.

### What the updater does, and does not do

`ops/image/updater/updater.sh` is the only code that touches Docker, and it is deliberately small:

1. **Pull first.** `docker pull <repo>:<version>` runs while the old container keeps serving, so
   downtime is only the backup and the swap.
2. Stop the service, archive `data/` (logs excluded) to `backups/`, keep three.
3. Set `TSUKAIMA_IMAGE_TAG` in `.env` and `docker compose up -d --no-deps tsukaima`.
4. Wait for the image's own healthcheck **and** for the container to actually run the new tag.
5. On timeout or `unhealthy`, restore the previous tag and report `rolled_back`.
6. Remove images other than the running one and the rollback target.

Trust boundary:

- The request carries a **version**, never an image name. The image is always
  `"$TSUKAIMA_IMAGE_REPO:<validated version>"` from the updater's own configuration, so a
  compromised app container cannot make the updater run another image.
- The version must match strict SemVer before it reaches any command; malformed requests are
  rejected and recorded in `status.json`.
- A claimed request is renamed to `processing.json` first. If the updater dies mid-update the next
  start reports it as interrupted instead of replaying it.
- The updater controls exactly one Compose service (`--no-deps tsukaima`) and cannot recreate
  itself.
- The updater container holds `/var/run/docker.sock`, which is root on the host. That is the cost
  of a UI-driven update. If it is not acceptable, leave the profile off and use one of the manual
  paths below; the app then simply reports that an update exists.

### Without the sidecar

```sh
cd /opt/tsukaima
docker compose pull && docker compose up -d                 # if the tag is `latest`
sh <repo>/ops/image/updater/updater.sh apply 1.4.0           # pinned, with backup and rollback
```

`apply` takes `TSUKAIMA_ROOT` and `TSUKAIMA_IMAGE_REPO` from the environment. Tools such as
Watchtower also work, but they cannot take the consistent data backup or roll back.

### Rollback

A failed update rolls back by itself. To roll back by hand, set `TSUKAIMA_IMAGE_TAG` to the previous
version and `docker compose up -d`. If the newer version migrated the database, stop the container
and restore the matching archive from `backups/` first; never run an older image on a newer schema.

### Limits

- `image` mode needs outbound HTTPS to the registry (`TSUKAIMA_IMAGE_REPOSITORY`). Without egress
  the card reports `registry_unreachable`; the app keeps working.
- Repository/GitHub cards in Settings still run against the `.git` baked into the image. They are
  informational in this mode; push and pull there do not change the running version.
- Rollbacks of data are manual by design.

## 5. Choosing

Use **`image`** when you run upstream as-is: smaller downloads, atomic replacement, automatic
rollback, and the running version is always what the registry says it is.

Use **`source`** when the agent or you modify the code: a plain image replacement would discard
those changes, and the governed workspace/proposal flow is what keeps them reviewable.

If you start on `source` and later want `image`, commit or export your changes first, switch
`TSUKAIMA_UPGRADE_MODE`, and deploy the published image once; `/data` carries over unchanged.
