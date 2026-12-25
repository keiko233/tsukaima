/**
 * [LITERATURE-FIRST] De-Obfuscating GUI-Bypass Static Sieve (ADR 0018).
 *
 * Grounded in WeaveBench (arXiv:2606.09426v3, E5.4 CLI bypass of GUI),
 * HybridCUA (2026), and HybridSpec-CUA (arXiv:2612.00870v1):
 * Defense-in-depth static command filter blocking shell-routed GUI/touch/capture
 * injection primitives (including quote-splitting and inline base64-to-shell payloads).
 * Primary security boundary remains OS UID/group isolation of `/dev/uinput` and ADB broker scoping.
 */

export interface GuiBypassSieveResult {
	readonly blocked: boolean;
	readonly matchedPattern?: string | undefined;
	readonly reason?: string | undefined;
	readonly recoveryHint?: string | undefined;
}

const GUI_BYPASS_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
	{
		name: "x11_wayland_input_cli",
		re: /\b(?:xdotool|ydotool|wtype|dotool|wmctrl|cliclick)\b/iu,
	},
	{
		name: "python_gui_input_lib",
		re: /\b(?:pyautogui|pynput|evdev|uinput|XTestFake(?:Key|Button|Motion)Event)\b/iu,
	},
	{
		name: "raw_uinput_device_access",
		re: /\/dev\/(?:uinput|input\/event\d*)/iu,
	},
	{
		name: "adb_input_or_monkey_bypass",
		re: /\badb\b[\s\S]{0,80}\b(?:shell\s+(?:cmd\s+)?(?:input|sendevent|monkey)|exec-out\s+screencap)\b/iu,
	},
	{
		name: "shell_screenshot_bypass",
		re: /\b(?:gnome-screenshot|scrot|grim|slurp|xwd|ffmpeg\s+[^\n]*-f\s+x11grab|import\s+-window\s+root)\b/iu,
	},
];

const INLINE_BASE64_SHELL_RE =
	/(?:echo|printf)\s+['"]?([A-Za-z0-9+/=]{12,})['"]?\s*\|\s*base64\s+(?:-d|--decode)\s*\|\s*(?:sh|bash|zsh|dash)\b/iu;

function deobfuscateShellCommand(raw: string): string {
	// Collapse adjacent empty/concatenated quotes like "in""put" or 'xdo'tool and backslash-letter escapes.
	let normalized = raw
		.replace(/""|''/gu, "")
		.replace(/\\([A-Za-z0-9_/-])/gu, "$1")
		.replace(/['"]([A-Za-z0-9_/-]+)['"]/gu, "$1")
		.replace(/\s+/gu, " ")
		.trim();

	// Inspect inline base64-decoded shell pipelines for hidden GUI bypasses.
	const b64Match = INLINE_BASE64_SHELL_RE.exec(raw);
	if (b64Match?.[1] !== undefined) {
		try {
			const decoded = Buffer.from(b64Match[1], "base64").toString("utf8");
			if (decoded.length > 0) {
				normalized = `${normalized} ${decoded.replace(/""|''/gu, "").replace(/\s+/gu, " ")}`;
			}
		} catch {}
	}

	return normalized;
}

export function evaluateGuiBypassSieve(command: string): GuiBypassSieveResult {
	const inspected = deobfuscateShellCommand(command);
	for (const { name, re } of GUI_BYPASS_PATTERNS) {
		if (re.test(inspected) || re.test(command)) {
			return {
				blocked: true,
				matchedPattern: name,
				reason: `gui_bypass_blocked:${name}`,
				recoveryHint:
					"Use device_act, device_observe, or MotorTimelineChunk instead of shell-routed GUI/touch/screenshot commands.",
			};
		}
	}
	return { blocked: false };
}
