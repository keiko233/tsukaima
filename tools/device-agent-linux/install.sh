#!/usr/bin/env bash
set -euo pipefail

REPO="keiko233/tsukaima"
BINARY_NAME="tsukaima-device-agent"
INSTALL_DIR="${TSUKAIMA_INSTALL_DIR:-$HOME/.local/bin}"
REQUESTED_VERSION=""

usage() {
	cat <<EOF
Install ${BINARY_NAME} from GitHub Releases (${REPO}).

Usage:
  install.sh [--version vX.Y.Z]

Options:
  --version <tag>   Install a specific release tag (for example v0.56.0).
                    Defaults to the latest GitHub Release.
  -h, --help        Show this help message.

Environment:
  TSUKAIMA_INSTALL_DIR  Destination directory (default: \$HOME/.local/bin)
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--version)
			if [[ $# -lt 2 || -z "$2" ]]; then
				echo "error: --version requires a value (for example v0.56.0)" >&2
				exit 1
			fi
			REQUESTED_VERSION="$2"
			shift 2
			;;
		--version=*)
			REQUESTED_VERSION="${1#*=}"
			if [[ -z "$REQUESTED_VERSION" ]]; then
				echo "error: --version requires a value (for example v0.56.0)" >&2
				exit 1
			fi
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "error: unknown argument: $1" >&2
			usage >&2
			exit 1
			;;
	esac
done

require_cmd() {
	if ! command -v "$1" >/dev/null 2>&1; then
		echo "error: required command not found: $1" >&2
		exit 1
	fi
}

require_cmd uname
require_cmd tar
require_cmd sha256sum
require_cmd curl

os="$(uname -s)"
if [[ "$os" != "Linux" ]]; then
	echo "error: ${BINARY_NAME} only supports Linux (detected: ${os})" >&2
	exit 1
fi

raw_arch="$(uname -m)"
case "$raw_arch" in
	x86_64|amd64)
		arch="x86_64"
		;;
	aarch64|arm64)
		arch="aarch64"
		;;
	*)
		echo "error: unsupported Linux architecture: ${raw_arch} (supported: x86_64, aarch64)" >&2
		exit 1
		;;
esac

if [[ -n "$REQUESTED_VERSION" ]]; then
	if [[ "$REQUESTED_VERSION" == v* ]]; then
		tag="$REQUESTED_VERSION"
	else
		tag="v${REQUESTED_VERSION}"
	fi
else
	api_url="https://api.github.com/repos/${REPO}/releases/latest"
	tag="$(
		curl -fsSL \
			-H "Accept: application/vnd.github+json" \
			-H "User-Agent: ${BINARY_NAME}-installer" \
			"$api_url" \
			| sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
			| head -n 1
	)"
	if [[ -z "$tag" ]]; then
		echo "error: failed to resolve latest release tag from ${api_url}" >&2
		exit 1
	fi
fi

archive="${BINARY_NAME}-${tag}-linux-${arch}.tar.gz"
checksum="${archive}.sha256"
base_url="https://github.com/${REPO}/releases/download/${tag}"

tmp_dir="$(mktemp -d)"
cleanup() {
	rm -rf "$tmp_dir"
}
trap cleanup EXIT

echo "Downloading ${archive} (${tag}, linux/${arch})..."
curl -fsSL -o "${tmp_dir}/${archive}" "${base_url}/${archive}"
curl -fsSL -o "${tmp_dir}/${checksum}" "${base_url}/${checksum}"

echo "Verifying SHA-256 checksum..."
(
	cd "$tmp_dir"
	sha256sum -c "$checksum"
)

tar -C "$tmp_dir" -xzf "${tmp_dir}/${archive}" "$BINARY_NAME"

mkdir -p "$INSTALL_DIR"
install_path="${INSTALL_DIR}/${BINARY_NAME}"
if command -v install >/dev/null 2>&1; then
	install -m 0755 "${tmp_dir}/${BINARY_NAME}" "$install_path"
else
	cp "${tmp_dir}/${BINARY_NAME}" "$install_path"
	chmod 0755 "$install_path"
fi

echo ""
echo "Installed ${BINARY_NAME} ${tag} to ${install_path}"

case ":${PATH}:" in
	*":${INSTALL_DIR}:"*)
		;;
	*)
		echo "Note: ${INSTALL_DIR} is not in your PATH. Add it with:"
		echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
		;;
esac

cat <<EOF

Next steps:
  1. Check host dependencies and capture/input readiness:
     ${install_path} doctor
  2. Install and enable the systemd user service:
     ${install_path} install-service --gateway-url <WS_URL> --auth-token <TOKEN>
EOF
