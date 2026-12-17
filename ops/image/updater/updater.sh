#!/bin/sh
# Applies a published Tsukaima image to a Compose deployment: pull, back up, recreate, verify,
# and roll back when the new container never becomes healthy.
#
#   updater.sh watch            # sidecar: heartbeat, then apply requests the app drops in
#   updater.sh poll             # one pass of `watch`
#   updater.sh apply <version>  # apply a release by hand, for example 1.4.0
#   updater.sh apply latest     # follow the `latest` tag instead of a pinned version
#
# Trust boundary. The app container never holds the Docker socket. It writes a request file with
# a version, and this script alone decides what to run: the image is always
# "$TSUKAIMA_IMAGE_REPO:<validated version>", never a string taken from the request. Anything
# that is not a strict SemVer version is rejected before it reaches docker.
#
# Portable POSIX sh (busybox ash in the sidecar, dash/bash on a host).
set -eu

ROOT="${TSUKAIMA_ROOT:-}"
IMAGE_REPO="${TSUKAIMA_IMAGE_REPO:-}"
SERVICE="${TSUKAIMA_SERVICE:-tsukaima}"
POLL_SECONDS="${POLL_SECONDS:-5}"
HEARTBEAT_SECONDS="${HEARTBEAT_SECONDS:-20}"
HEALTH_POLL_SECONDS="${HEALTH_POLL_SECONDS:-3}"
READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-240}"
STOP_TIMEOUT_SECONDS="${STOP_TIMEOUT_SECONDS:-30}"
BACKUP="${BACKUP:-1}"
BACKUP_KEEP="${BACKUP_KEEP:-3}"

log() {
	printf '%s updater: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

die() {
	log "$*"
	exit 1
}

[ -n "$ROOT" ] || die "TSUKAIMA_ROOT is required (absolute path of the deployment directory)"
[ -n "$IMAGE_REPO" ] || die "TSUKAIMA_IMAGE_REPO is required (for example ghcr.io/<owner>/tsukaima)"
case "$ROOT" in /*) ;; *) die "TSUKAIMA_ROOT must be an absolute path" ;; esac

COMPOSE_FILE="${COMPOSE_FILE:-$ROOT/compose.yaml}"
ENV_FILE="$ROOT/.env"
DATA_DIR="${TSUKAIMA_DATA_DIR_HOST:-$ROOT/data}"
UPDATER_DIR="$DATA_DIR/updater"
REQUEST_FILE="$UPDATER_DIR/request.json"
PROCESSING_FILE="$UPDATER_DIR/processing.json"
STATUS_FILE="$UPDATER_DIR/status.json"
HEARTBEAT_FILE="$UPDATER_DIR/heartbeat"

compose() {
	if [ -f "$ROOT/compose.override.yaml" ]; then
		docker compose -f "$COMPOSE_FILE" -f "$ROOT/compose.override.yaml" --project-directory "$ROOT" "$@"
	else
		docker compose -f "$COMPOSE_FILE" --project-directory "$ROOT" "$@"
	fi
}

valid_version() {
	printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}

valid_id() {
	printf '%s' "$1" | grep -Eq '^[A-Za-z0-9-]{1,64}$'
}

get_env() {
	sed -n "s|^$1=||p" "$ENV_FILE" 2>/dev/null | tail -n1
}

set_env() {
	if grep -q "^$1=" "$ENV_FILE" 2>/dev/null; then
		sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"
	else
		printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
	fi
}

ensure_dir() {
	if [ ! -d "$UPDATER_DIR" ]; then
		mkdir -p "$UPDATER_DIR"
		# The app runs unprivileged and must be able to drop request.json here.
		owner="$(stat -c '%u:%g' "$DATA_DIR" 2>/dev/null || true)"
		if [ -n "$owner" ]; then chown "$owner" "$UPDATER_DIR" 2>/dev/null || true; fi
	fi
	mkdir -p "$UPDATER_DIR/done"
}

# Status is what the app reads back. Written atomically so it never sees a partial file.
write_status() {
	id="$1"
	state="$2"
	message="$(printf '%s' "${3:-}" | tr -d '"\\' | tr '\n\t' '  ' | cut -c1-300)"
	printf '{"requestId":"%s","state":"%s","message":"%s","updatedAt":"%s"}\n' \
		"$id" "$state" "$message" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STATUS_FILE.tmp"
	chmod 0644 "$STATUS_FILE.tmp"
	mv "$STATUS_FILE.tmp" "$STATUS_FILE"
}

container_id() {
	compose ps -q "$SERVICE" 2>/dev/null | head -n1
}

# Healthy means the image's own HEALTHCHECK (/readyz) passed *and* the container really runs the
# requested image, so a stale container left by a failed `up` is never mistaken for success.
wait_ready() {
	want="$1"
	deadline=$(($(date +%s) + READY_TIMEOUT_SECONDS))
	while [ "$(date +%s)" -lt "$deadline" ]; do
		cid="$(container_id || true)"
		if [ -n "$cid" ]; then
			image="$(docker inspect -f '{{.Config.Image}}' "$cid" 2>/dev/null || true)"
			health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || true)"
			if [ "$image" = "$want" ] && [ "$health" = "healthy" ]; then return 0; fi
			if [ "$image" = "$want" ] && [ "$health" = "unhealthy" ]; then return 1; fi
		fi
		sleep "$HEALTH_POLL_SECONDS"
	done
	return 1
}

backup_data() {
	[ "$BACKUP" = "1" ] || return 0
	[ -f "$DATA_DIR/domain.sqlite" ] || return 0
	mkdir -p "$ROOT/backups"
	BACKUP_PATH="$ROOT/backups/data-$(date -u +%Y%m%dT%H%M%SZ).tgz"
	tar -C "$ROOT" -czf "$BACKUP_PATH" --exclude='data/logs' "$(basename "$DATA_DIR")" || {
		rm -f "$BACKUP_PATH"
		return 1
	}
	# shellcheck disable=SC2012
	ls -1t "$ROOT/backups"/data-*.tgz 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | while IFS= read -r old; do
		rm -f "$old"
	done
}

prune_images() {
	keep_a="$1"
	keep_b="$2"
	docker image ls "$IMAGE_REPO" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | while IFS= read -r ref; do
		case "$ref" in *":<none>" | "") continue ;; esac
		[ "$ref" = "$keep_a" ] || [ "$ref" = "$keep_b" ] || docker image rm "$ref" >/dev/null 2>&1 || true
	done
}

# Applies one release. Order matters for downtime: the slow network pull happens while the old
# container keeps serving; the container is stopped only for the data backup and the swap.
apply_update() {
	id="$1"
	tag="$2"
	BACKUP_PATH=""
	target="$IMAGE_REPO:$tag"
	previous_tag="$(get_env TSUKAIMA_IMAGE_TAG)"
	previous="$IMAGE_REPO:$previous_tag"

	if [ -z "$previous_tag" ]; then
		write_status "$id" failed "TSUKAIMA_IMAGE_TAG is missing from $ENV_FILE, so there is nothing to roll back to"
		return 1
	fi
	if [ "$previous_tag" = "$tag" ] && [ "$tag" != "latest" ]; then
		write_status "$id" completed "already running $tag"
		return 0
	fi

	write_status "$id" pulling "pulling $target"
	log "pulling $target"
	if ! pull_output="$(docker pull "$target" 2>&1)"; then
		write_status "$id" failed "docker pull failed: $(printf '%s' "$pull_output" | tail -n1)"
		return 1
	fi

	write_status "$id" backing_up "stopping $SERVICE for a consistent data backup"
	log "stopping $SERVICE"
	compose stop -t "$STOP_TIMEOUT_SECONDS" "$SERVICE" >/dev/null 2>&1 || true
	if ! backup_data; then
		compose start "$SERVICE" >/dev/null 2>&1 || true
		write_status "$id" failed "could not archive the data directory; the previous version keeps running"
		return 1
	fi

	cp -a "$ENV_FILE" "$ENV_FILE.before-update" 2>/dev/null || true
	set_env TSUKAIMA_IMAGE_TAG "$tag"
	write_status "$id" restarting "starting $target"
	log "recreating $SERVICE with $target"
	compose up -d --no-deps "$SERVICE" >/dev/null 2>&1 || true

	if wait_ready "$target"; then
		log "$target is healthy"
		prune_images "$target" "$previous"
		write_status "$id" completed "now running $tag"
		return 0
	fi

	log "$target did not become healthy; rolling back to $previous"
	set_env TSUKAIMA_IMAGE_TAG "$previous_tag"
	compose up -d --no-deps "$SERVICE" >/dev/null 2>&1 || true
	wait_ready "$previous" || log "previous image $previous is not healthy either; inspect the container"
	message="$tag did not become healthy; restored $previous_tag"
	[ -z "$BACKUP_PATH" ] || message="$message (data backup: $BACKUP_PATH)"
	write_status "$id" rolled_back "$message"
	return 1
}

request_field() {
	sed -n "s/^[[:space:]]*\"$1\":[[:space:]]*\"\([^\"]*\)\".*\$/\1/p" "$2" | head -n1
}

# A previous updater process died mid-update. Never replay it: report it and let the operator look.
recover_interrupted() {
	[ -f "$PROCESSING_FILE" ] || return 0
	id="$(request_field id "$PROCESSING_FILE")"
	log "found an interrupted update ($id)"
	if valid_id "$id"; then
		write_status "$id" failed "the updater was interrupted mid-update; check the container and data backups"
		mv "$PROCESSING_FILE" "$UPDATER_DIR/done/$id.json"
	else
		rm -f "$PROCESSING_FILE"
	fi
}

poll_once() {
	ensure_dir
	touch "$HEARTBEAT_FILE"
	recover_interrupted
	[ -f "$REQUEST_FILE" ] || return 0
	# Claim the request first so a crash or a second updater can never apply it twice.
	mv "$REQUEST_FILE" "$PROCESSING_FILE" 2>/dev/null || return 0
	id="$(request_field id "$PROCESSING_FILE")"
	version="$(request_field targetVersion "$PROCESSING_FILE")"
	if ! valid_id "$id" || ! valid_version "$version"; then
		log "rejected a malformed update request"
		valid_id "$id" && write_status "$id" failed "rejected: the request is not a valid release version"
		rm -f "$PROCESSING_FILE"
		return 0
	fi
	log "update request $id -> $version"
	if apply_update "$id" "$version"; then
		log "update $id finished"
	else
		log "update $id failed"
	fi
	mv "$PROCESSING_FILE" "$UPDATER_DIR/done/$id.json" 2>/dev/null || true
	# Keep a short audit trail, not an unbounded one.
	# shellcheck disable=SC2012
	ls -1t "$UPDATER_DIR/done"/*.json 2>/dev/null | tail -n +21 | while IFS= read -r old; do
		rm -f "$old"
	done
}

watch_requests() {
	ensure_dir
	# A long pull or health wait must not look like a dead updater to the app.
	(
		while :; do
			touch "$HEARTBEAT_FILE" 2>/dev/null || true
			sleep "$HEARTBEAT_SECONDS"
		done
	) &
	ticker=$!
	trap 'kill "$ticker" 2>/dev/null || true' EXIT INT TERM
	log "watching $UPDATER_DIR for update requests (image $IMAGE_REPO)"
	while :; do
		poll_once || log "poll failed; continuing"
		sleep "$POLL_SECONDS"
	done
}

command="${1:-watch}"
case "$command" in
watch) watch_requests ;;
poll) poll_once ;;
apply)
	tag="${2:-}"
	if [ "$tag" != "latest" ] && ! valid_version "$tag"; then
		die "usage: updater.sh apply <version|latest>"
	fi
	ensure_dir
	apply_update "manual-$(date -u +%Y%m%dT%H%M%SZ)" "$tag"
	;;
*) die "usage: updater.sh [watch|poll|apply <version|latest>]" ;;
esac
