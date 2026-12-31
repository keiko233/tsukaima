# syntax=docker/dockerfile:1.29

# Two ways to get dependencies, both keyed by the lockfile and workspace manifests:
#
# - Host deploys (ops/deploy/deploy.sh) prepare a `tsukaima-deps:<key>` image once and pass it as
#   DEPS_IMAGE, so an ordinary build never runs `bun install`.
# - CI (.github/workflows/image.yml) passes `DEPS_IMAGE=deps`, the stage below. The stage copies
#   only manifests, so BuildKit's layer cache (registry-backed in CI) reuses node_modules until
#   the lockfile or a dependency-bearing manifest field changes, whatever else in the repository
#   moved.
#
# BUN_IMAGE is pinned by CI so the base layer, and every cache entry above it, stays stable.
ARG BUN_IMAGE=oven/bun:latest
ARG DEPS_IMAGE=${BUN_IMAGE}

# Target `manifests`: only what `bun install` reads. Release bumps rewrite every workspace
# package.json's `version`, which dependency resolution does not read; strip it so a version-only
# bump cannot invalidate the dependency cache and re-export node_modules on every release. The RUN
# re-executes when any file changes, but its normalized output is identical, so the COPY below
# (keyed by content) stays a cache hit.
FROM ${BUN_IMAGE} AS manifests
RUN --mount=type=bind,target=/ctx \
	mkdir -p /out \
	&& cd /ctx \
	&& find . -mindepth 1 -maxdepth 3 \
		\( -name node_modules -o -name .git \) -prune -o \
		\( -name package.json -o -name bun.lock -o -name bunfig.toml \) -type f -print0 \
		| xargs -0 -r cp --parents -t /out \
	&& cd /out \
	&& find . -name package.json -type f -print0 \
		| bun -e 'const { readFileSync, writeFileSync } = require("node:fs"); for (const file of (await Bun.stdin.text()).split("\0").filter(Boolean)) { const manifest = JSON.parse(readFileSync(file, "utf8")); if ("version" in manifest) { delete manifest.version; writeFileSync(file, JSON.stringify(manifest, null, "\t") + "\n"); } }'

# Target `deps`: toolchain plus installed node_modules. Built on demand, not on every deploy.
FROM ${BUN_IMAGE} AS deps
WORKDIR /app
ENV CI=1

# `canvas` (sticker-meme) downloads a prebuilt binary and falls back to node-gyp when that
# download is unavailable. Keep the compiler toolchain so a clean build never depends on a
# network fetch from GitHub releases.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		build-essential \
		python3 \
		pkg-config \
		libcairo2-dev \
		libpango1.0-dev \
		libjpeg-dev \
		libgif-dev \
		librsvg2-dev \
	&& rm -rf /var/lib/apt/lists/*

COPY --from=manifests /out/ ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
	bun install --frozen-lockfile

# Target `deps-ready`: the dependency source, whichever way it was produced. The runtime stage
# copies node_modules from here rather than from `build`, so a WebUI build that writes into
# node_modules (Vite's cache) can never change the layer's content hash.
FROM ${DEPS_IMAGE} AS deps-ready
WORKDIR /app
ENV CI=1
RUN test -d /app/node_modules || { \
		echo "missing node_modules: build the dependency image first (ops/deploy/prepare-deps.sh)" >&2; \
		exit 1; \
	}

# Target `build` and `runtime`: the deployable image. Everything up to the dependency image is
# already prepared, so this only re-checks out source, builds the WebUI, and splits outputs into
# independent layers.
FROM deps-ready AS build
COPY . .
RUN bun run check:version
RUN bun run --filter '@tsukaima/web' build
# Keep workspace dev dependencies (Vite, Tailwind, TanStack Router, Paraglide) so in-container
# upgrades can install updated packages and rebuild `@tsukaima/web` without an external redeploy.

# Strip gitignored Paraglide/Inlang build-time plugin caches (~15 MiB duplicated across workspaces)
# and split `apps/web/dist` into `/web-dist/dist` with epoch-clamped mtimes so backend-only
# releases don't re-pull the WebUI bundle and vice versa.
RUN find /app -type d -path '*/project.inlang/cache' -prune -exec rm -rf {} + \
	&& mkdir -p /runtime /web-dist \
	&& mv /app/apps/web/dist /web-dist/dist \
	&& for entry in /app/* /app/.[!.]*; do \
		[ "$entry" = "/app/node_modules" ] || mv "$entry" /runtime/; \
	done \
	&& find /web-dist -exec touch -h -d @0 {} +

# Isolated GitHub CLI fetcher: Renovate bumps GH_VERSION frequently, so keeping `gh` in its own
# stage + `COPY --link` prevents a CLI bump from invalidating the 380 MiB apt layer and 222 MiB
# node_modules layer.
FROM ${BUN_IMAGE} AS gh-bin
ARG GH_VERSION=2.108.0
RUN gh_arch="$(dpkg --print-architecture)" \
	&& url="https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gh_arch}.tar.gz" \
	&& bun -e 'const r = await fetch(process.argv[1]); if (!r.ok) throw new Error(`gh download failed: HTTP ${r.status}`); await Bun.write("/tmp/gh.tar.gz", r);' "$url" \
	&& tar -xzf /tmp/gh.tar.gz -C /tmp \
	&& mkdir -p /out \
	&& install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${gh_arch}/bin/gh" /out/gh \
	&& touch -h -d @0 /out/gh \
	&& rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_${gh_arch}"

# Isolated `uv` / `uvx` fetcher: runs Python-based stdio MCP servers and skills. Decoupled from
# apt and node_modules via `COPY --link` so bumping UV_VERSION pulls only ~16 MiB.
FROM ${BUN_IMAGE} AS uv-bin
ARG UV_VERSION=0.13.9
RUN runtime_arch="$(dpkg --print-architecture)" \
	&& case "$runtime_arch" in \
		amd64) uv_arch=x86_64 ;; \
		arm64) uv_arch=aarch64 ;; \
		*) echo "unsupported architecture: $runtime_arch" >&2; exit 1 ;; \
	esac \
	&& url="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" \
	&& bun -e 'const r = await fetch(process.argv[1]); if (!r.ok) throw new Error(`uv download failed: HTTP ${r.status}`); await Bun.write("/tmp/uv.tar.gz", r);' "$url" \
	&& tar -xzf /tmp/uv.tar.gz -C /tmp \
	&& mkdir -p /out \
	&& install -m 0755 "/tmp/uv-${uv_arch}-unknown-linux-gnu/uv" "/tmp/uv-${uv_arch}-unknown-linux-gnu/uvx" /out/ \
	&& touch -h -d @0 /out/uv /out/uvx \
	&& rm -rf /tmp/uv.tar.gz "/tmp/uv-${uv_arch}-unknown-linux-gnu"

# Optional slim runtime target for immutable `image`-upgrade deployments that never compile native
# node-gyp addons in-container (omits build-essential, pkg-config, and *-dev header packages).
FROM ${BUN_IMAGE} AS runtime-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		android-tools-adb \
		bubblewrap \
		ca-certificates \
		curl \
		ffmpeg \
		git \
		openssh-client \
		poppler-data \
		poppler-utils \
		python3 \
		python3-venv \
		ripgrep \
		tini \
		libcairo2 \
		libpango-1.0-0 \
		libjpeg62-turbo \
		libgif7 \
		librsvg2-2 \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /app /data /home/bun/.bun/install/cache \
	&& chown -R 1000:1000 /app /data /home/bun/.bun
WORKDIR /app
ENV NODE_ENV=production \
	TSUKAIMA_HOST=0.0.0.0 \
	TSUKAIMA_PORT=7420 \
	TSUKAIMA_DATA_DIR=/data \
	TSUKAIMA_WEB_DIST=/app/apps/web/dist \
	TSUKAIMA_BUN_SMOL=0 \
	UV_TOOL_DIR=/data/mcp/uv-tools \
	UV_TOOL_BIN_DIR=/data/mcp/bin \
	PATH=/data/mcp/bin:/usr/local/bin:/home/bun/.local/bin:$PATH
COPY --link --from=gh-bin /out/gh /usr/local/bin/gh
COPY --link --from=uv-bin /out/uv /out/uvx /usr/local/bin/
COPY --link --from=deps-ready --chown=1000:1000 /app/node_modules /app/node_modules
COPY --link --from=build --chown=1000:1000 /web-dist/dist /app/apps/web/dist
COPY --link --from=build --chown=1000:1000 /runtime /app
ARG TSUKAIMA_IMAGE_REPOSITORY=""
ARG TSUKAIMA_COMMIT=""
ENV TSUKAIMA_IMAGE_REPOSITORY=${TSUKAIMA_IMAGE_REPOSITORY} \
	TSUKAIMA_COMMIT=${TSUKAIMA_COMMIT}
USER bun
EXPOSE 7420
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
	CMD ["bun", "-e", "const r=await fetch('http://127.0.0.1:7420/readyz');process.exit(r.status===204?0:1)"]
ENTRYPOINT ["/usr/bin/tini", "--"]
# Set `TSUKAIMA_BUN_SMOL=1` on memory-constrained hosts to opt into `bun --smol` (reduces steady
# JSC heap footprint at the cost of more frequent GC cycles and slightly higher p95 CPU/latency).
CMD ["sh", "-c", "if [ \"${TSUKAIMA_BUN_SMOL:-0}\" = \"1\" ]; then exec bun --smol apps/server/src/main.ts; else exec bun apps/server/src/main.ts; fi"]

FROM ${BUN_IMAGE} AS runtime
# Canvas ships bundled shared libraries when it uses a prebuilt binary; a source build links
# these system libraries instead, so both paths work at runtime. Keep the native build toolchain
# in runtime as well so in-container upgrades can install or rebuild native packages without
# requiring an external `FORCE_DEPS=1` host redeploy. Python needs venv/pip because a stdio MCP
# server or skill script may create its own virtualenv and install packages into it.
# Pre-create writable `/app`, `/data`, and Bun cache dirs here (UID/GID 1000 = `bun`) so no
# post-COPY `RUN` layer needs to rebuild on every release.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		android-tools-adb \
		bubblewrap \
		build-essential \
		ca-certificates \
		curl \
		ffmpeg \
		git \
		openssh-client \
		pkg-config \
		poppler-data \
		poppler-utils \
		python3 \
		python3-pip \
		python3-venv \
		ripgrep \
		tini \
		libcairo2 \
		libcairo2-dev \
		libpango-1.0-0 \
		libpango1.0-dev \
		libjpeg62-turbo \
		libjpeg-dev \
		libgif7 \
		libgif-dev \
		librsvg2-2 \
		librsvg2-dev \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /app /data /home/bun/.bun/install/cache \
	&& chown -R 1000:1000 /app /data /home/bun/.bun

WORKDIR /app
# `uv tool` installs persist under `/data/mcp/` (the mounted volume), while `pip install --user`
# and Bun package caches write below the running user's home; keep both `/data/mcp/bin` and
# `~/.local/bin` on PATH for skill scripts, admin commands, and stdio MCP servers.
ENV NODE_ENV=production \
	TSUKAIMA_HOST=0.0.0.0 \
	TSUKAIMA_PORT=7420 \
	TSUKAIMA_DATA_DIR=/data \
	TSUKAIMA_WEB_DIST=/app/apps/web/dist \
	TSUKAIMA_BUN_SMOL=0 \
	UV_TOOL_DIR=/data/mcp/uv-tools \
	UV_TOOL_BIN_DIR=/data/mcp/bin \
	PATH=/data/mcp/bin:/usr/local/bin:/home/bun/.local/bin:$PATH

# All copied artifacts use `COPY --link` (with numeric UID:GID 1000:1000 for `bun`, required by
# BuildKit's containerd snapshotter) ordered from least-frequently changed to most-frequently
# changed so updating any single artifact never cascade-invalidates downstream layers.
# `bun` stays able to write `/app/.git` so governed workspace worktrees keep working.
COPY --link --from=gh-bin /out/gh /usr/local/bin/gh
COPY --link --from=uv-bin /out/uv /out/uvx /usr/local/bin/
COPY --link --from=deps-ready --chown=1000:1000 /app/node_modules /app/node_modules
COPY --link --from=build --chown=1000:1000 /web-dist/dist /app/apps/web/dist
COPY --link --from=build --chown=1000:1000 /runtime /app

# Build identity. Declared last so a new revision only rewrites image metadata, never the layers
# above. The repository tells the `image` upgrade mode which registry to watch for newer
# releases; the commit is shown as the running revision. Compose may override either.
ARG TSUKAIMA_IMAGE_REPOSITORY=""
ARG TSUKAIMA_COMMIT=""
ENV TSUKAIMA_IMAGE_REPOSITORY=${TSUKAIMA_IMAGE_REPOSITORY} \
	TSUKAIMA_COMMIT=${TSUKAIMA_COMMIT}
USER bun
EXPOSE 7420
VOLUME ["/data"]

LABEL org.opencontainers.image.title="tsukaima" \
	org.opencontainers.image.description="Bot-native agent runtime and WebUI"

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
	CMD ["bun", "-e", "const r=await fetch('http://127.0.0.1:7420/readyz');process.exit(r.status===204?0:1)"]

ENTRYPOINT ["/usr/bin/tini", "--"]
# Set `TSUKAIMA_BUN_SMOL=1` on memory-constrained hosts to opt into `bun --smol` (reduces steady
# JSC heap footprint at the cost of more frequent GC cycles and slightly higher p95 CPU/latency).
CMD ["sh", "-c", "if [ \"${TSUKAIMA_BUN_SMOL:-0}\" = \"1\" ]; then exec bun --smol apps/server/src/main.ts; else exec bun apps/server/src/main.ts; fi"]
