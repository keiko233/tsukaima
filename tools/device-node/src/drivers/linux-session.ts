import type { DeviceCapability } from "@tsukaima/contracts";
import { decodeUtf8, type ExecCommandResult } from "./types.ts";

export type LinuxCompositorKind =
	| "gamescope"
	| "hyprland"
	| "sway"
	| "wlroots"
	| "gnome"
	| "kde"
	| "x11";

export interface DiscoveredLinuxSession {
	readonly compositor?: LinuxCompositorKind;
	readonly display?: string;
	readonly eisSocket?: string;
	readonly env: Readonly<Record<string, string>>;
	readonly kind: "wayland" | "x11" | "headless";
	/**
	 * Installed/usable CLI tools probed on the host (`undefined` when unprobed, e.g. legacy 3/5-field mocks).
	 */
	readonly probedTools?: ReadonlySet<string>;
}

const ALLOWED_SESSION_ENV_KEYS = new Set([
	"DBUS_SESSION_BUS_ADDRESS",
	"DISPLAY",
	"HYPRLAND_INSTANCE_SIGNATURE",
	"KDE_FULL_SESSION",
	"SWAYSOCK",
	"XAUTHORITY",
	"XDG_CURRENT_DESKTOP",
	"XDG_SESSION_TYPE",
]);

const KNOWN_COMPOSITORS = new Set<LinuxCompositorKind>([
	"gamescope",
	"gnome",
	"hyprland",
	"kde",
	"sway",
	"wlroots",
	"x11",
]);

/**
 * Discovers active Wayland/X11 session sockets, desktop environment variables
 * (`DBUS_SESSION_BUS_ADDRESS`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `DISPLAY`,
 * `XAUTHORITY`, `KDE_FULL_SESSION`), and available capture/input/a11y tools in a single pass.
 *
 * Output format:
 * `<kind>|<xdgDir>|<displaySock>|<eisSock>|<compositor>|<toolsCsv>|<tabSeparatedEnvKv>`
 */
export const SESSION_DISCOVERY_SCRIPT = [
	'UID_NUM="$(id -u 2>/dev/null || printf 1000)"',
	'XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"',
	'EIS_SOCK=""',
	'for e in "$XDG_DIR"/gamescope-*-ei "$XDG_DIR"/eis-*; do',
	'  case "$e" in *.lock|*"*") continue ;; esac',
	'  if [ -S "$e" ]; then EIS_SOCK="$e"; break; fi',
	"done",
	'DBUS_ADDR="${DBUS_SESSION_BUS_ADDRESS:-}"',
	'SESS_TYPE="${XDG_SESSION_TYPE:-}"',
	'CURR_DESK="${XDG_CURRENT_DESKTOP:-}"',
	'DISP_VAL="${DISPLAY:-}"',
	'XAUTH_VAL="${XAUTHORITY:-}"',
	'KDE_SESS="${KDE_FULL_SESSION:-}"',
	'HYPR_SIG="${HYPRLAND_INSTANCE_SIGNATURE:-}"',
	'SWAY_SOCK="${SWAYSOCK:-}"',
	'PROC_COMP=""',
	"for comm_file in /proc/[0-9]*/comm; do",
	'  [ -r "$comm_file" ] || continue',
	'  pdir="${comm_file%/comm}"',
	'  [ -r "$pdir/environ" ] || continue',
	'  IFS= read -r cname < "$comm_file" 2>/dev/null || continue',
	'  case "$cname" in',
	'    kwin_wayland|plasmashell) [ -z "$PROC_COMP" ] && PROC_COMP="kde" ;;',
	'    gnome-shell) [ -z "$PROC_COMP" ] && PROC_COMP="gnome" ;;',
	'    Hyprland) [ -z "$PROC_COMP" ] && PROC_COMP="hyprland" ;;',
	'    sway) [ -z "$PROC_COMP" ] && PROC_COMP="sway" ;;',
	'    gamescope) [ -z "$PROC_COMP" ] && PROC_COMP="gamescope" ;;',
	'    weston|cage) [ -z "$PROC_COMP" ] && PROC_COMP="wlroots" ;;',
	"    *) continue ;;",
	"  esac",
	"  while IFS= read -r kv; do",
	'    case "$kv" in',
	'      DBUS_SESSION_BUS_ADDRESS=*) [ -z "$DBUS_ADDR" ] && DBUS_ADDR="${kv#*=}" ;;',
	'      XDG_SESSION_TYPE=*) [ -z "$SESS_TYPE" ] && SESS_TYPE="${kv#*=}" ;;',
	'      XDG_CURRENT_DESKTOP=*) [ -z "$CURR_DESK" ] && CURR_DESK="${kv#*=}" ;;',
	'      DISPLAY=*) [ -z "$DISP_VAL" ] && DISP_VAL="${kv#*=}" ;;',
	'      XAUTHORITY=*) [ -z "$XAUTH_VAL" ] && XAUTH_VAL="${kv#*=}" ;;',
	'      KDE_FULL_SESSION=*) [ -z "$KDE_SESS" ] && KDE_SESS="${kv#*=}" ;;',
	'      HYPRLAND_INSTANCE_SIGNATURE=*) [ -z "$HYPR_SIG" ] && HYPR_SIG="${kv#*=}" ;;',
	'      SWAYSOCK=*) [ -z "$SWAY_SOCK" ] && SWAY_SOCK="${kv#*=}" ;;',
	"    esac",
	"  done <<EOF_TSK_ENV",
	"$(tr '\\000' '\\n' < \"$pdir/environ\" 2>/dev/null)",
	"EOF_TSK_ENV",
	'  [ -n "$DBUS_ADDR" ] && [ -n "$CURR_DESK" ] && break',
	"done",
	'if [ -z "$DBUS_ADDR" ] && [ -S "$XDG_DIR/bus" ]; then',
	'  DBUS_ADDR="unix:path=$XDG_DIR/bus"',
	"fi",
	'if [ -z "$XAUTH_VAL" ]; then',
	'  for xa in "$XDG_DIR"/xauth_* "${HOME:-/nonexistent}/.Xauthority"; do',
	'    case "$xa" in *"*") continue ;; esac',
	'    if [ -r "$xa" ]; then XAUTH_VAL="$xa"; break; fi',
	"  done",
	"fi",
	'TOOLS=""',
	'add_tool() { TOOLS="${TOOLS:+$TOOLS,}$1"; }',
	"for bin in grim wayshot weston-screenshooter spectacle gnome-screenshot maim import scrot ffmpeg wtype xdotool ei-client wl-copy xclip wmctrl wlr-randr xdpyinfo hyprctl swaymsg qdbus qdbus6 gdbus python3; do",
	'  command -v "$bin" >/dev/null 2>&1 && add_tool "$bin"',
	"done",
	"if command -v ydotool >/dev/null 2>&1; then",
	'  if [ -S "${YDOTOOL_SOCKET:-/tmp/.ydotool_socket}" ] || [ -S "$XDG_DIR/.ydotool_socket" ] || [ -w /dev/uinput ]; then',
	'    add_tool "ydotool"',
	"  fi",
	"fi",
	"if command -v python3 >/dev/null 2>&1; then",
	'  python3 -c \'import ctypes.util, dbus; raise SystemExit(0 if ctypes.util.find_library("ei") else 1)\' >/dev/null 2>&1 && add_tool "kde_eis"',
	'  HAS_ATSPI=""',
	"  for td in /usr/lib/girepository-1.0 /usr/lib64/girepository-1.0 /usr/lib/*-linux-gnu/girepository-1.0 /usr/local/lib/girepository-1.0; do",
	'    if [ -f "$td/Atspi-2.0.typelib" ]; then HAS_ATSPI="1"; break; fi',
	"  done",
	'  if [ -n "$HAS_ATSPI" ]; then',
	"    for gd in /usr/lib/python*/site-packages/gi /usr/lib64/python*/site-packages/gi /usr/lib/python3/dist-packages/gi; do",
	'      if [ -d "$gd" ]; then add_tool "atspi"; break; fi',
	"    done",
	"  fi",
	"fi",
	'[ -z "$TOOLS" ] && TOOLS="-"',
	"TAB=\"$(printf '\\t')\"",
	'ENV_KV=""',
	"add_env() {",
	'  [ -n "$2" ] || return 0',
	"  clean=\"$(printf '%s' \"$2\" | tr -d '|\\r\\n\\t')\"",
	'  [ -n "$clean" ] || return 0',
	'  ENV_KV="${ENV_KV:+$ENV_KV$TAB}$1=$clean"',
	"}",
	'add_env DBUS_SESSION_BUS_ADDRESS "$DBUS_ADDR"',
	'add_env XDG_CURRENT_DESKTOP "$CURR_DESK"',
	'add_env DISPLAY "$DISP_VAL"',
	'add_env XAUTHORITY "$XAUTH_VAL"',
	'add_env KDE_FULL_SESSION "$KDE_SESS"',
	'add_env HYPRLAND_INSTANCE_SIGNATURE "$HYPR_SIG"',
	'add_env SWAYSOCK "$SWAY_SOCK"',
	'for cand in "$XDG_DIR"/wayland-* "$XDG_DIR"/gamescope-*; do',
	'  case "$cand" in *.lock|*-ei|*"*") continue ;; esac',
	'  if [ -S "$cand" ]; then',
	'    BASE="$(basename "$cand")"',
	'    COMP="${PROC_COMP:-wlroots}"',
	'    case "$BASE" in gamescope-*) COMP="gamescope" ;; esac',
	'    case "$CURR_DESK" in *KDE*|*kde*|*Plasma*) COMP="kde" ;; *GNOME*|*gnome*) COMP="gnome" ;; *Hyprland*) COMP="hyprland" ;; *sway*|*Sway*) COMP="sway" ;; esac',
	'    add_env XDG_SESSION_TYPE "${SESS_TYPE:-wayland}"',
	'    printf "wayland|%s|%s|%s|%s|%s|%s\\n" "$XDG_DIR" "$BASE" "$EIS_SOCK" "$COMP" "$TOOLS" "$ENV_KV"',
	"    exit 0",
	"  fi",
	"done",
	"for xsock in /tmp/.X11-unix/X*; do",
	'  case "$xsock" in *"*") continue ;; esac',
	'  if [ -S "$xsock" ]; then',
	'    NUM="${xsock#/tmp/.X11-unix/X}"',
	'    add_env XDG_SESSION_TYPE "${SESS_TYPE:-x11}"',
	'    printf "x11|%s|:%s|%s|x11|%s|%s\\n" "$XDG_DIR" "$NUM" "$EIS_SOCK" "$TOOLS" "$ENV_KV"',
	"    exit 0",
	"  fi",
	"done",
	'printf "headless|%s||||%s|%s\\n" "$XDG_DIR" "$TOOLS" "$ENV_KV"',
].join("\n");

export function hasSessionTool(session: DiscoveredLinuxSession, tool: string): boolean {
	return session.probedTools === undefined || session.probedTools.has(tool);
}

function hasAnyTool(tools: ReadonlySet<string>, names: readonly string[]): boolean {
	return names.some((name) => tools.has(name));
}

export function parseDiscoveredLinuxSession(stdout: string): DiscoveredLinuxSession {
	const line = stdout.trim().split(/\r?\n/u)[0] ?? "";
	const parts = line.split("|");
	const [rawKind, xdgDir, sock, eisSock, rawComp, rawTools, rawEnvKv] = parts;

	const env: Record<string, string> = {};
	if (xdgDir !== undefined && xdgDir.length > 0) {
		env.XDG_RUNTIME_DIR = xdgDir;
	}
	if (eisSock !== undefined && eisSock.length > 0) {
		env.LIBEI_SOCKET = eisSock;
	}
	if (rawEnvKv !== undefined && rawEnvKv.length > 0) {
		for (const item of rawEnvKv.split("\t")) {
			const eq = item.indexOf("=");
			if (eq <= 0) continue;
			const key = item.slice(0, eq);
			const val = item.slice(eq + 1);
			if (ALLOWED_SESSION_ENV_KEYS.has(key) && val.length > 0) {
				env[key] = val;
			}
		}
	}

	let probedTools: ReadonlySet<string> | undefined;
	if (parts.length >= 6 && rawTools !== undefined && rawTools.length > 0) {
		probedTools =
			rawTools === "-"
				? new Set<string>()
				: new Set(
						rawTools
							.split(",")
							.map((entry) => entry.trim())
							.filter((entry) => entry.length > 0),
					);
	}

	const compositor =
		rawComp !== undefined && KNOWN_COMPOSITORS.has(rawComp as LinuxCompositorKind)
			? (rawComp as LinuxCompositorKind)
			: undefined;

	if (rawKind === "wayland" && sock !== undefined && sock.length > 0) {
		env.WAYLAND_DISPLAY = sock;
		if (parts.length >= 6 && env.XDG_SESSION_TYPE === undefined) {
			env.XDG_SESSION_TYPE = "wayland";
		}
		return {
			...(compositor === undefined ? {} : { compositor }),
			display: sock,
			...(eisSock !== undefined && eisSock.length > 0 ? { eisSocket: eisSock } : {}),
			env,
			kind: "wayland",
			...(probedTools === undefined ? {} : { probedTools }),
		};
	}
	if (rawKind === "x11" && sock !== undefined && sock.length > 0) {
		env.DISPLAY = sock;
		if (parts.length >= 6 && env.XDG_SESSION_TYPE === undefined) {
			env.XDG_SESSION_TYPE = "x11";
		}
		return {
			...(compositor === undefined ? {} : { compositor }),
			display: sock,
			...(eisSock !== undefined && eisSock.length > 0 ? { eisSocket: eisSock } : {}),
			env,
			kind: "x11",
			...(probedTools === undefined ? {} : { probedTools }),
		};
	}
	return {
		env,
		kind: "headless",
		...(probedTools === undefined ? {} : { probedTools }),
	};
}

export function buildLocalLinuxSession(options: {
	readonly explicitDisplay?: string | undefined;
	readonly explicitSessionType?: "x11" | "wayland" | undefined;
}): DiscoveredLinuxSession {
	const localWayland =
		options.explicitSessionType === "wayland" ||
		(options.explicitSessionType === undefined &&
			(process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY !== undefined));
	const display =
		options.explicitDisplay ?? (localWayland ? process.env.WAYLAND_DISPLAY : process.env.DISPLAY);
	const kind: DiscoveredLinuxSession["kind"] = localWayland
		? "wayland"
		: display !== undefined
			? "x11"
			: "headless";
	const eisSocket = process.env.LIBEI_SOCKET;
	const env: Record<string, string> = {};
	for (const key of [
		"XDG_RUNTIME_DIR",
		"DBUS_SESSION_BUS_ADDRESS",
		"XDG_SESSION_TYPE",
		"XDG_CURRENT_DESKTOP",
		"DISPLAY",
		"XAUTHORITY",
		"KDE_FULL_SESSION",
	] as const) {
		const val = process.env[key];
		if (val !== undefined && val.length > 0) env[key] = val;
	}
	if (
		env.DBUS_SESSION_BUS_ADDRESS === undefined &&
		env.XDG_RUNTIME_DIR !== undefined &&
		options.explicitSessionType === undefined
	) {
		env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
	}
	if (kind === "wayland" && display !== undefined) env.WAYLAND_DISPLAY = display;
	if (kind === "x11" && display !== undefined) env.DISPLAY = display;
	if (eisSocket !== undefined && eisSocket.length > 0) env.LIBEI_SOCKET = eisSocket;
	return {
		...(display === undefined ? {} : { display }),
		...(eisSocket === undefined || eisSocket.length === 0 ? {} : { eisSocket }),
		env,
		kind,
	};
}

export function resolveLinuxTargetProfile(input: {
	readonly enableAtSpi: boolean;
	readonly includeShellCapability: boolean;
	readonly session: DiscoveredLinuxSession;
}): {
	readonly capabilities: DeviceCapability[];
	readonly captureBackend: string;
	readonly inputBackend: string;
} {
	const { enableAtSpi, includeShellCapability, session } = input;
	const tools = session.probedTools;

	if (tools === undefined) {
		const capabilities: DeviceCapability[] = [
			...(includeShellCapability ? (["shell"] as const) : []),
			"frame.capture",
			"ui.tree",
			...(enableAtSpi ? (["a11y"] as const) : []),
			"pointer",
			"keyboard",
			"system",
			"autopilot",
		];
		const inputBackend =
			session.eisSocket !== undefined
				? "libei+atspi2"
				: session.kind === "wayland"
					? "ydotool/wtype+atspi2"
					: "xdotool+atspi2";
		const captureBackend = session.kind === "wayland" ? "wayland-grim" : "x11-maim";
		return { capabilities, captureBackend, inputBackend };
	}

	const hasDbus = Boolean(session.env.DBUS_SESSION_BUS_ADDRESS);
	let canCapture = false;
	let captureBackend = "none";
	let canPointer = false;
	let canKeyboard = false;
	const inputParts: string[] = [];

	if (session.kind === "wayland") {
		const isKde = session.compositor === "kde";
		const isGnome = session.compositor === "gnome";
		if (!isKde && !isGnome && tools.has("grim")) {
			canCapture = true;
			captureBackend = "wayland-grim";
		} else if (!isKde && !isGnome && tools.has("wayshot")) {
			canCapture = true;
			captureBackend = "wayland-wayshot";
		} else if (tools.has("spectacle") && hasDbus) {
			canCapture = true;
			captureBackend = "wayland-spectacle";
		} else if (tools.has("gnome-screenshot") && hasDbus) {
			canCapture = true;
			captureBackend = "wayland-gnome-screenshot";
		} else if (tools.has("weston-screenshooter")) {
			canCapture = true;
			captureBackend = "wayland-weston";
		} else if (hasAnyTool(tools, ["grim", "wayshot", "spectacle", "gnome-screenshot"])) {
			canCapture = true;
			captureBackend = tools.has("grim") ? "wayland-grim" : "wayland-portal-fallback";
		}

		const hasLibei =
			session.compositor === "kde"
				? tools.has("kde_eis") && (session.env.DBUS_SESSION_BUS_ADDRESS?.length ?? 0) > 0
				: session.eisSocket !== undefined && tools.has("ei-client");
		const hasYdotool = tools.has("ydotool");
		const hasWtype = tools.has("wtype");
		canPointer = hasLibei || hasYdotool;
		canKeyboard = hasWtype || hasYdotool;
		if (tools.has("kde_eis")) inputParts.push("kde-eis");
		else if (hasLibei) inputParts.push("libei");
		else if (hasYdotool && hasWtype) inputParts.push("ydotool/wtype");
		else if (hasYdotool) inputParts.push("ydotool");
		else if (hasWtype) inputParts.push("wtype");
	} else {
		if (tools.has("maim")) {
			canCapture = true;
			captureBackend = "x11-maim";
		} else if (tools.has("import")) {
			canCapture = true;
			captureBackend = "x11-import";
		} else if (tools.has("scrot")) {
			canCapture = true;
			captureBackend = "x11-scrot";
		} else if (tools.has("ffmpeg")) {
			canCapture = true;
			captureBackend = "x11-ffmpeg";
		}
		if (tools.has("xdotool")) {
			canPointer = true;
			canKeyboard = true;
			inputParts.push("xdotool");
		}
	}

	const canA11y = enableAtSpi && tools.has("atspi") && (session.kind === "x11" || hasDbus);
	if (canA11y) inputParts.push("atspi2");

	const capabilities: DeviceCapability[] = [
		...(includeShellCapability ? (["shell"] as const) : []),
		...(canCapture ? (["frame.capture"] as const) : []),
		...(canA11y ? (["ui.tree", "a11y"] as const) : []),
		...(canPointer ? (["pointer"] as const) : []),
		...(canKeyboard ? (["keyboard"] as const) : []),
		"system",
		...(canCapture && (canPointer || canKeyboard || canA11y) ? (["autopilot"] as const) : []),
	];

	return {
		capabilities,
		captureBackend,
		inputBackend: inputParts.length > 0 ? inputParts.join("+") : "none",
	};
}

export function assertLinuxExecSucceeded(
	res: ExecCommandResult,
	action: string,
	command: readonly string[],
): void {
	if (res.exitCode === 0) return;
	const firstLine =
		`${res.stderr}\n${decodeUtf8(res.stdout)}`
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";
	const detail = firstLine.length > 0 ? `: ${firstLine.slice(0, 200)}` : ` (exit ${res.exitCode})`;
	throw new Error(`linux_input_failed(${action}) via ${command[0] ?? "cmd"}${detail}`);
}
