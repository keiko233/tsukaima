import {
	pixelBoundsToNormalized,
	type DeviceActiveApp,
	type DeviceResolution,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import { decodeUtf8, type ExecCommandOptions, type ExecCommandResult } from "./types.ts";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export interface DiscoveredLinuxSession {
	readonly display?: string;
	readonly env: Readonly<Record<string, string>>;
	readonly kind: "wayland" | "x11" | "headless";
}

export interface CapturedLinuxFrame {
	readonly bytes: Uint8Array;
	readonly dimensions?: DeviceResolution;
	readonly mimeType: "image/png" | "image/jpeg";
}

export type ScopedLinuxExec = (
	command: readonly string[],
	options?: ExecCommandOptions,
) => Promise<ExecCommandResult>;

export function parsePngDimensions(bytes: Uint8Array): DeviceResolution | undefined {
	if (bytes.byteLength < 24) return undefined;
	for (let i = 0; i < PNG_MAGIC.length; i += 1) {
		if (bytes[i] !== PNG_MAGIC[i]) return undefined;
	}
	if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	if (width < 1 || width > 32_768 || height < 1 || height > 32_768) return undefined;
	return { height, width };
}

export function parseJpegDimensions(bytes: Uint8Array): DeviceResolution | undefined {
	if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
	let offset = 2;
	while (offset + 8 < bytes.byteLength) {
		if (bytes[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		const marker = bytes[offset + 1] ?? 0;
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
			offset += 2;
			continue;
		}
		const segLen = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
		if (segLen < 2 || offset + 2 + segLen > bytes.byteLength) return undefined;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof && offset + 8 < bytes.byteLength) {
			const height = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
			const width = ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0);
			if (width >= 1 && width <= 32_768 && height >= 1 && height <= 32_768) {
				return { height, width };
			}
			return undefined;
		}
		offset += 2 + segLen;
	}
	return undefined;
}

export function decodeCapturedImageBytes(bytes: Uint8Array): CapturedLinuxFrame | undefined {
	if (bytes.byteLength < 16) return undefined;
	const pngDims = parsePngDimensions(bytes);
	if (pngDims !== undefined) {
		return { bytes, dimensions: pngDims, mimeType: "image/png" };
	}
	let isPngMagic = true;
	for (let i = 0; i < PNG_MAGIC.length; i += 1) {
		if (bytes[i] !== PNG_MAGIC[i]) {
			isPngMagic = false;
			break;
		}
	}
	if (isPngMagic) {
		return { bytes, mimeType: "image/png" };
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		const jpegDims = parseJpegDimensions(bytes);
		return {
			bytes,
			...(jpegDims === undefined ? {} : { dimensions: jpegDims }),
			mimeType: "image/jpeg",
		};
	}
	return undefined;
}

export const SESSION_DISCOVERY_SCRIPT = [
	'UID_NUM="$(id -u 2>/dev/null || printf 1000)"',
	'XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"',
	'for cand in "$XDG_DIR"/wayland-*; do',
	'  case "$cand" in *.lock|*"*") continue ;; esac',
	'  if [ -S "$cand" ]; then',
	'    printf "wayland|%s|%s\\n" "$XDG_DIR" "$(basename "$cand")"',
	"    exit 0",
	"  fi",
	"done",
	"for xsock in /tmp/.X11-unix/X*; do",
	'  case "$xsock" in *"*") continue ;; esac',
	'  if [ -S "$xsock" ]; then',
	'    NUM="${xsock#/tmp/.X11-unix/X}"',
	'    printf "x11|%s|:%s\\n" "$XDG_DIR" "$NUM"',
	"    exit 0",
	"  fi",
	"done",
	'printf "headless|%s|\\n" "$XDG_DIR"',
].join("\n");

const WAYLAND_CAPTURE_FALLBACK_SCRIPT = [
	'WORK_DIR="$(mktemp -d "${TSK_CAPTURE_TMP:-/tmp}/tsk-wlshot-XXXXXX" 2>/dev/null || printf "/tmp/tsk-wlshot-$$")"',
	'mkdir -p "$WORK_DIR"',
	'cleanup() { rm -rf "$WORK_DIR" >/dev/null 2>&1 || true; }',
	"trap cleanup EXIT",
	'OUT_FILE="$WORK_DIR/shot.png"',
	"if command -v weston-screenshooter >/dev/null 2>&1; then",
	'  (cd "$WORK_DIR" && weston-screenshooter >/dev/null 2>&1) || true',
	'  for cand in "$WORK_DIR"/wayland-screenshot-*.png; do',
	'    if [ -s "$cand" ]; then cat "$cand"; exit 0; fi',
	"  done",
	"fi",
	'if command -v spectacle >/dev/null 2>&1 && spectacle -b -n -o "$OUT_FILE" >/dev/null 2>&1 && [ -s "$OUT_FILE" ]; then',
	'  cat "$OUT_FILE"',
	"  exit 0",
	"fi",
	'if command -v gnome-screenshot >/dev/null 2>&1 && gnome-screenshot -f "$OUT_FILE" >/dev/null 2>&1 && [ -s "$OUT_FILE" ]; then',
	'  cat "$OUT_FILE"',
	"  exit 0",
	"fi",
	"exit 1",
].join("\n");

const X11_CAPTURE_FALLBACK_SCRIPT = [
	'WORK_DIR="$(mktemp -d "${TSK_CAPTURE_TMP:-/tmp}/tsk-x11shot-XXXXXX" 2>/dev/null || printf "/tmp/tsk-x11shot-$$")"',
	'mkdir -p "$WORK_DIR"',
	'cleanup() { rm -rf "$WORK_DIR" >/dev/null 2>&1 || true; }',
	"trap cleanup EXIT",
	'OUT_FILE="$WORK_DIR/shot.png"',
	'if command -v scrot >/dev/null 2>&1 && scrot -o "$OUT_FILE" >/dev/null 2>&1 && [ -s "$OUT_FILE" ]; then',
	'  cat "$OUT_FILE"',
	"  exit 0",
	"fi",
	"if command -v ffmpeg >/dev/null 2>&1; then",
	'  ffmpeg -nostdin -loglevel error -f x11grab -video_size "${TSK_VIDEO_SIZE:-1920x1080}" -i "${DISPLAY:-:0}" -frames:v 1 -f image2pipe -vcodec png - 2>/dev/null && exit 0',
	"fi",
	"exit 1",
].join("\n");

export const ATSPI_PROBE_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
    desktop = Atspi.get_desktop(0)
    out = []
    def walk(node, depth=0):
        if not node or len(out) >= int(sys.argv[1]) or depth > 9:
            return
        try:
            state = node.get_state_set()
            if state.contains(Atspi.StateType.SHOWING):
                comp = node.get_component_iface()
                if comp:
                    ext = comp.get_extents(Atspi.CoordType.SCREEN)
                    role = node.get_role_name() or "widget"
                    name = (node.get_name() or "").strip()
                    interactive = role in ("push button", "toggle button", "check box", "radio button", "text", "entry", "combo box", "menu item", "page tab", "link")
                    if ext.width > 0 and ext.height > 0 and (interactive or name):
                        out.append({"role": role.replace(" ", "_"), "label": name, "interactive": interactive, "x": ext.x, "y": ext.y, "w": ext.width, "h": ext.height})
            for i in range(min(node.get_child_count(), 40)):
                walk(node.get_child_at_index(i), depth + 1)
        except Exception:
            pass
    for i in range(desktop.get_child_count()):
        walk(desktop.get_child_at_index(i), 0)
    print(json.dumps(out))
except Exception:
    print("[]")
`.trim();

export async function detectLinuxResolution(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
	lastObserved: DeviceResolution | undefined,
	fallback: DeviceResolution,
): Promise<{ readonly observed?: DeviceResolution; readonly resolution: DeviceResolution }> {
	if (session.kind === "wayland") {
		const wlr = await exec(["wlr-randr"], { timeoutMs: 2_000 });
		if (wlr.exitCode === 0) {
			const match = /(\d{3,5})x(\d{3,5})\s+px[^\r\n]*current/iu.exec(decodeUtf8(wlr.stdout));
			if (match !== null) {
				const parsed = { height: Number(match[2]), width: Number(match[1]) };
				return { observed: parsed, resolution: parsed };
			}
		}
		return { resolution: lastObserved ?? fallback };
	}
	const res = await exec(["xdpyinfo"], { timeoutMs: 2_000 });
	if (res.exitCode === 0) {
		const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/iu.exec(decodeUtf8(res.stdout));
		if (match !== null) {
			const parsed = { height: Number(match[2]), width: Number(match[1]) };
			return { observed: parsed, resolution: parsed };
		}
	}
	return { resolution: lastObserved ?? fallback };
}

export async function detectLinuxActiveWindow(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
): Promise<DeviceActiveApp | undefined> {
	if (session.kind === "wayland") {
		const hypr = await exec(["hyprctl", "activewindow", "-j"], { timeoutMs: 1_500 });
		if (hypr.exitCode === 0) {
			try {
				const parsed = JSON.parse(decodeUtf8(hypr.stdout)) as {
					readonly address?: string;
					readonly class?: string;
					readonly pid?: number;
					readonly title?: string;
				};
				if (parsed.class !== undefined || parsed.title !== undefined) {
					return {
						...(parsed.class ? { appId: parsed.class } : {}),
						...(typeof parsed.pid === "number" && parsed.pid >= 0 ? { pid: parsed.pid } : {}),
						...(parsed.title ? { title: parsed.title } : {}),
						...(parsed.address ? { windowId: parsed.address } : {}),
					};
				}
			} catch {}
		}
		return undefined;
	}
	const winRes = await exec(["xdotool", "getactivewindow"], { timeoutMs: 1_500 });
	if (winRes.exitCode !== 0) return undefined;
	const windowId = decodeUtf8(winRes.stdout).trim();
	if (windowId.length === 0) return undefined;
	const nameRes = await exec(["xdotool", "getwindowname", windowId], {
		timeoutMs: 1_500,
	});
	const title = nameRes.exitCode === 0 ? decodeUtf8(nameRes.stdout).trim() : undefined;
	return {
		...(title !== undefined && title.length > 0 ? { title } : {}),
		windowId,
	};
}

export async function captureLinuxScreenshot(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
	hintResolution: DeviceResolution,
): Promise<CapturedLinuxFrame | undefined> {
	if (session.kind === "wayland") {
		const grim = await exec(["grim", "-t", "png", "-"], { timeoutMs: 6_000 });
		if (grim.exitCode === 0 && grim.stdout.byteLength > 0) {
			const decoded = decodeCapturedImageBytes(grim.stdout);
			if (decoded !== undefined) return decoded;
		}
		const fallback = await exec(["sh", "-c", WAYLAND_CAPTURE_FALLBACK_SCRIPT], {
			env: { TSK_CAPTURE_TMP: session.env.XDG_RUNTIME_DIR ?? "/tmp" },
			timeoutMs: 8_000,
		});
		if (fallback.exitCode === 0 && fallback.stdout.byteLength > 0) {
			return decodeCapturedImageBytes(fallback.stdout);
		}
		return undefined;
	}

	for (const cmd of [
		["maim", "--format=png", "--hidecursor"],
		["import", "-window", "root", "png:-"],
	] as const) {
		const res = await exec(cmd, { timeoutMs: 6_000 });
		if (res.exitCode === 0 && res.stdout.byteLength > 0) {
			const decoded = decodeCapturedImageBytes(res.stdout);
			if (decoded !== undefined) return decoded;
		}
	}
	const x11Fallback = await exec(["sh", "-c", X11_CAPTURE_FALLBACK_SCRIPT], {
		env: {
			TSK_CAPTURE_TMP: "/tmp",
			TSK_VIDEO_SIZE: `${hintResolution.width}x${hintResolution.height}`,
		},
		timeoutMs: 8_000,
	});
	if (x11Fallback.exitCode === 0 && x11Fallback.stdout.byteLength > 0) {
		return decodeCapturedImageBytes(x11Fallback.stdout);
	}
	return undefined;
}

export function formatMissingFrameReason(session: DiscoveredLinuxSession): string {
	if (session.kind === "headless") {
		return "No active Wayland or X11 display socket detected on this Linux host (headless SSH session). Start a desktop session or launch headless Waydroid/Cage/Weston first.";
	}
	if (session.kind === "wayland") {
		return `Screenshot capture failed on WAYLAND (${session.display ?? "wayland-0"}): install grim (for wlroots/Cage/Sway/Hyprland), spectacle, gnome-screenshot, or run headless weston with --debug for weston-screenshooter.`;
	}
	return `Screenshot capture failed on X11 (${session.display ?? ":0"}): install maim, scrot, imagemagick (import), or ffmpeg.`;
}

export async function probeLinuxAtSpiNodes(
	exec: ScopedLinuxExec,
	resolution: DeviceResolution,
	maxNodes: number,
): Promise<DeviceUiNode[] | undefined> {
	const res = await exec(["python3", "-c", ATSPI_PROBE_SCRIPT, String(maxNodes)], {
		timeoutMs: 3_500,
	});
	if (res.exitCode !== 0) return undefined;
	try {
		const raw = JSON.parse(decodeUtf8(res.stdout)) as readonly {
			readonly h: number;
			readonly interactive: boolean;
			readonly label: string;
			readonly role: string;
			readonly w: number;
			readonly x: number;
			readonly y: number;
		}[];
		if (!Array.isArray(raw)) return undefined;
		return raw.slice(0, maxNodes).map((item, index) => ({
			bounds: pixelBoundsToNormalized(
				{ x1: item.x, x2: item.x + item.w, y1: item.y, y2: item.y + item.h },
				resolution,
			),
			enabled: true,
			interactive: item.interactive,
			...(item.label.length > 0 ? { label: item.label.slice(0, 512) } : {}),
			ref: `#${index + 1}`,
			role: item.role.slice(0, 128),
		}));
	} catch {
		return undefined;
	}
}
