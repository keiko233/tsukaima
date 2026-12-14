import type { DeviceActiveApp, DeviceResolution, DeviceUiNode } from "@tsukaima/contracts";
import {
	ATSPI_TREE_PROBE_SCRIPT,
	normalizeLinuxAtSpiEntries,
	type RawLinuxAtSpiEntry,
} from "./linux-a11y-bridge.ts";
import {
	hasSessionTool,
	SESSION_DISCOVERY_SCRIPT,
	type DiscoveredLinuxSession,
} from "./linux-session.ts";
import { decodeUtf8, type ExecCommandOptions, type ExecCommandResult } from "./types.ts";

export { hasSessionTool, SESSION_DISCOVERY_SCRIPT, type DiscoveredLinuxSession };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const BACKEND_SKIP_TTL_MS = 60_000;

export interface CapturedLinuxFrame {
	readonly backend?: string;
	readonly bytes: Uint8Array;
	readonly dimensions?: DeviceResolution;
	readonly mimeType: "image/png" | "image/jpeg";
}

export interface LinuxCaptureBackendCache {
	skipGrimUntilMs?: number;
	skipMaimUntilMs?: number;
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

export function decodeCapturedImageBytes(
	bytes: Uint8Array,
	backend?: string,
): CapturedLinuxFrame | undefined {
	if (bytes.byteLength < 16) return undefined;
	const pngDims = parsePngDimensions(bytes);
	if (pngDims !== undefined) {
		return {
			...(backend === undefined ? {} : { backend }),
			bytes,
			dimensions: pngDims,
			mimeType: "image/png",
		};
	}
	let isPngMagic = true;
	for (let i = 0; i < PNG_MAGIC.length; i += 1) {
		if (bytes[i] !== PNG_MAGIC[i]) {
			isPngMagic = false;
			break;
		}
	}
	if (isPngMagic) {
		return {
			...(backend === undefined ? {} : { backend }),
			bytes,
			mimeType: "image/png",
		};
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		const jpegDims = parseJpegDimensions(bytes);
		return {
			...(backend === undefined ? {} : { backend }),
			bytes,
			...(jpegDims === undefined ? {} : { dimensions: jpegDims }),
			mimeType: "image/jpeg",
		};
	}
	return undefined;
}

const WAYLAND_CAPTURE_FALLBACK_SCRIPT = [
	'if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${TSK_CAPTURE_TMP:-/tmp}/bus" ]; then',
	'  DBUS_SESSION_BUS_ADDRESS="unix:path=${TSK_CAPTURE_TMP}/bus"',
	"  export DBUS_SESSION_BUS_ADDRESS",
	"fi",
	'WORK_DIR="$(mktemp -d "${TSK_CAPTURE_TMP:-/tmp}/tsk-wlshot-XXXXXX" 2>/dev/null || printf "/tmp/tsk-wlshot-$$")"',
	'mkdir -p "$WORK_DIR"',
	'cleanup() { rm -rf "$WORK_DIR" >/dev/null 2>&1 || true; }',
	"trap cleanup EXIT",
	'OUT_FILE="$WORK_DIR/shot.png"',
	"if command -v wayshot >/dev/null 2>&1; then",
	"  wayshot --stdout 2>/dev/null && exit 0",
	"fi",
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

export async function detectLinuxResolution(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
	lastObserved: DeviceResolution | undefined,
	fallback: DeviceResolution,
): Promise<{ readonly observed?: DeviceResolution; readonly resolution: DeviceResolution }> {
	if (session.kind === "wayland") {
		if (hasSessionTool(session, "wlr-randr")) {
			const wlr = await exec(["wlr-randr"], { timeoutMs: 2_000 });
			if (wlr.exitCode === 0) {
				const match = /(\d{3,5})x(\d{3,5})\s+px[^\r\n]*current/iu.exec(decodeUtf8(wlr.stdout));
				if (match !== null) {
					const parsed = { height: Number(match[2]), width: Number(match[1]) };
					return { observed: parsed, resolution: parsed };
				}
			}
		}
		return { resolution: lastObserved ?? fallback };
	}
	if (hasSessionTool(session, "xdpyinfo")) {
		const res = await exec(["xdpyinfo"], { timeoutMs: 2_000 });
		if (res.exitCode === 0) {
			const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/iu.exec(decodeUtf8(res.stdout));
			if (match !== null) {
				const parsed = { height: Number(match[2]), width: Number(match[1]) };
				return { observed: parsed, resolution: parsed };
			}
		}
	}
	return { resolution: lastObserved ?? fallback };
}

export async function detectLinuxActiveWindow(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
): Promise<DeviceActiveApp | undefined> {
	if (session.kind === "wayland") {
		if (hasSessionTool(session, "hyprctl")) {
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
		}
		if (hasSessionTool(session, "swaymsg")) {
			const sway = await exec(["swaymsg", "-t", "get_tree"], { timeoutMs: 1_500 });
			if (sway.exitCode === 0) {
				const text = decodeUtf8(sway.stdout);
				const focusedMatch =
					/"focused"\s*:\s*true[\s\S]{0,600}?"name"\s*:\s*"([^"]+)"(?:[\s\S]{0,400}?"app_id"\s*:\s*"([^"]*)")?/u.exec(
						text,
					);
				if (focusedMatch?.[1] !== undefined) {
					return {
						...(focusedMatch[2] ? { appId: focusedMatch[2] } : {}),
						title: focusedMatch[1],
					};
				}
			}
		}
		return undefined;
	}
	if (!hasSessionTool(session, "xdotool")) return undefined;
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
	fastCapture = false,
	cache?: LinuxCaptureBackendCache,
): Promise<CapturedLinuxFrame | undefined> {
	const now = Date.now();
	if (session.kind === "wayland") {
		const canTryGrim =
			hasSessionTool(session, "grim") &&
			session.compositor !== "kde" &&
			session.compositor !== "gnome" &&
			(cache?.skipGrimUntilMs === undefined || cache.skipGrimUntilMs <= now);
		if (canTryGrim) {
			if (fastCapture) {
				const grimJpeg = await exec(["grim", "-t", "jpeg", "-q", "82", "-"], { timeoutMs: 4_000 });
				if (grimJpeg.exitCode === 0 && grimJpeg.stdout.byteLength > 0) {
					const decoded = decodeCapturedImageBytes(grimJpeg.stdout, "wayland-grim-jpeg");
					if (decoded !== undefined) return decoded;
				}
			}
			const grim = await exec(["grim", "-t", "png", "-"], { timeoutMs: 6_000 });
			if (grim.exitCode === 0 && grim.stdout.byteLength > 0) {
				const decoded = decodeCapturedImageBytes(grim.stdout, "wayland-grim-png");
				if (decoded !== undefined) return decoded;
			}
		}

		const canTryWaylandFallback =
			hasSessionTool(session, "wayshot") ||
			hasSessionTool(session, "weston-screenshooter") ||
			hasSessionTool(session, "spectacle") ||
			hasSessionTool(session, "gnome-screenshot");
		if (!canTryWaylandFallback) return undefined;

		const fallback = await exec(["sh", "-c", WAYLAND_CAPTURE_FALLBACK_SCRIPT], {
			env: { TSK_CAPTURE_TMP: session.env.XDG_RUNTIME_DIR ?? "/tmp" },
			timeoutMs: 8_000,
		});
		if (fallback.exitCode === 0 && fallback.stdout.byteLength > 0) {
			const backendLabel =
				session.probedTools?.has("spectacle") &&
				!session.probedTools.has("wayshot") &&
				!session.probedTools.has("weston-screenshooter")
					? "wayland-spectacle"
					: "wayland-portal-fallback";
			const decoded = decodeCapturedImageBytes(fallback.stdout, backendLabel);
			if (decoded !== undefined) {
				if (canTryGrim && cache !== undefined) {
					cache.skipGrimUntilMs = now + BACKEND_SKIP_TTL_MS;
				}
				return decoded;
			}
		}
		return undefined;
	}

	const canTryMaim =
		hasSessionTool(session, "maim") &&
		(cache?.skipMaimUntilMs === undefined || cache.skipMaimUntilMs <= now);
	if (canTryMaim) {
		if (fastCapture) {
			const maimJpeg = await exec(["maim", "--format=jpg", "--quality=8", "--hidecursor"], {
				timeoutMs: 4_000,
			});
			if (maimJpeg.exitCode === 0 && maimJpeg.stdout.byteLength > 0) {
				const decoded = decodeCapturedImageBytes(maimJpeg.stdout, "x11-maim-jpeg");
				if (decoded !== undefined) return decoded;
			}
		}
		const maimPng = await exec(["maim", "--format=png", "--hidecursor"], { timeoutMs: 6_000 });
		if (maimPng.exitCode === 0 && maimPng.stdout.byteLength > 0) {
			const decoded = decodeCapturedImageBytes(maimPng.stdout, "x11-maim-png");
			if (decoded !== undefined) return decoded;
		}
	}

	if (hasSessionTool(session, "import")) {
		const imp = await exec(["import", "-window", "root", "png:-"], { timeoutMs: 6_000 });
		if (imp.exitCode === 0 && imp.stdout.byteLength > 0) {
			const decoded = decodeCapturedImageBytes(imp.stdout, "x11-import-png");
			if (decoded !== undefined) {
				if (canTryMaim && cache !== undefined) cache.skipMaimUntilMs = now + BACKEND_SKIP_TTL_MS;
				return decoded;
			}
		}
	}

	if (!hasSessionTool(session, "scrot") && !hasSessionTool(session, "ffmpeg")) {
		return undefined;
	}
	const x11Fallback = await exec(["sh", "-c", X11_CAPTURE_FALLBACK_SCRIPT], {
		env: {
			TSK_CAPTURE_TMP: "/tmp",
			TSK_VIDEO_SIZE: `${hintResolution.width}x${hintResolution.height}`,
		},
		timeoutMs: 8_000,
	});
	if (x11Fallback.exitCode === 0 && x11Fallback.stdout.byteLength > 0) {
		const decoded = decodeCapturedImageBytes(x11Fallback.stdout, "x11-ffmpeg-fallback");
		if (decoded !== undefined) {
			if (canTryMaim && cache !== undefined) cache.skipMaimUntilMs = now + BACKEND_SKIP_TTL_MS;
			return decoded;
		}
	}
	return undefined;
}

export function formatMissingFrameReason(session: DiscoveredLinuxSession): string {
	if (session.kind === "headless") {
		return "No active Wayland or X11 display socket detected on this Linux host (headless SSH session). Start a desktop session or launch headless Waydroid/Cage/Weston first.";
	}
	if (session.kind === "wayland") {
		const dbusHint =
			session.env.DBUS_SESSION_BUS_ADDRESS === undefined
				? " (DBUS_SESSION_BUS_ADDRESS not detected for portal/spectacle)"
				: "";
		return `Screenshot capture failed on WAYLAND (${session.display ?? "wayland-0"})${dbusHint}: install grim / wayshot (for wlroots/Cage/Sway/Hyprland/gamescope), spectacle, gnome-screenshot, or run headless weston with --debug for weston-screenshooter.`;
	}
	return `Screenshot capture failed on X11 (${session.display ?? ":0"}): install maim, scrot, imagemagick (import), or ffmpeg.`;
}

export async function probeLinuxAtSpiNodes(
	exec: ScopedLinuxExec,
	resolution: DeviceResolution,
	maxNodes: number,
	session?: DiscoveredLinuxSession,
): Promise<DeviceUiNode[] | undefined> {
	if (session !== undefined && !hasSessionTool(session, "atspi")) {
		return undefined;
	}
	const res = await exec(["python3", "-c", ATSPI_TREE_PROBE_SCRIPT, String(maxNodes)], {
		timeoutMs: 3_500,
	});
	if (res.exitCode !== 0) return undefined;
	try {
		const raw = JSON.parse(decodeUtf8(res.stdout)) as readonly RawLinuxAtSpiEntry[];
		if (!Array.isArray(raw)) return undefined;
		return normalizeLinuxAtSpiEntries(raw, resolution, maxNodes);
	} catch {
		return undefined;
	}
}
