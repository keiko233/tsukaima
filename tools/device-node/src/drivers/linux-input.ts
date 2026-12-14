import {
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceResolution,
} from "@tsukaima/contracts";
import {
	hasSessionTool,
	type DiscoveredLinuxSession,
	type ScopedLinuxExec,
} from "./linux-capture.ts";
import { assertLinuxExecSucceeded } from "./linux-session.ts";
import { decodeUtf8, type ExecCommandOptions } from "./types.ts";

const WAYLAND_MODIFIERS = new Set([
	"ctrl",
	"control",
	"alt",
	"shift",
	"super",
	"logo",
	"win",
	"meta",
]);

export function normalizeWaylandMod(mod: string): string {
	const lower = mod.toLowerCase();
	if (lower === "control") return "ctrl";
	if (lower === "super" || lower === "win" || lower === "meta") return "logo";
	return lower;
}

export interface LinuxInputExecutionContext {
	readonly exec: ScopedLinuxExec;
	readonly heldKeys: Set<string>;
	readonly onSyntheticPointer: (pt: { readonly x: number; readonly y: number }) => void;
	readonly resolution: DeviceResolution;
	readonly session: DiscoveredLinuxSession;
}

async function execChecked(
	exec: ScopedLinuxExec,
	action: string,
	command: readonly string[],
	options?: ExecCommandOptions,
): Promise<void> {
	const res = await exec(command, options);
	assertLinuxExecSucceeded(res, action, command);
}

async function movePointer(ctx: LinuxInputExecutionContext, x: number, y: number): Promise<void> {
	ctx.onSyntheticPointer({ x, y });
	const { exec, session } = ctx;
	if (session.kind === "wayland") {
		if (session.eisSocket !== undefined && hasSessionTool(session, "ei-client")) {
			const eiRes = await exec(
				["ei-client", "--socket", session.eisSocket, "pointer-abs", String(x), String(y)],
				{ timeoutMs: 1_500 },
			);
			if (eiRes.exitCode === 0) return;
		}
		if (!hasSessionTool(session, "ydotool")) {
			throw new Error(
				"linux_input_unavailable(pointer): install ydotool (with ydotoold) or enable libei on Wayland",
			);
		}
		await execChecked(exec, "mousemove", [
			"ydotool",
			"mousemove",
			"--absolute",
			"-x",
			String(x),
			"-y",
			String(y),
		]);
		return;
	}
	await execChecked(exec, "mousemove", ["xdotool", "mousemove", String(x), String(y)]);
}

async function clickButton(ctx: LinuxInputExecutionContext, button: string): Promise<void> {
	const { exec, session } = ctx;
	if (session.kind === "wayland") {
		if (session.eisSocket !== undefined && hasSessionTool(session, "ei-client")) {
			const eiRes = await exec(["ei-client", "--socket", session.eisSocket, "button", button], {
				timeoutMs: 1_500,
			});
			if (eiRes.exitCode === 0) return;
		}
		if (!hasSessionTool(session, "ydotool")) {
			throw new Error(
				"linux_input_unavailable(click): install ydotool (with ydotoold) or enable libei on Wayland",
			);
		}
		const code = button === "3" ? "0xC1" : button === "4" || button === "5" ? "0xC2" : "0xC0";
		await execChecked(exec, "click", ["ydotool", "click", code]);
		return;
	}
	await execChecked(exec, "click", ["xdotool", "click", button]);
}

async function sendHotkey(ctx: LinuxInputExecutionContext, keys: readonly string[]): Promise<void> {
	const { exec, session } = ctx;
	if (session.kind === "wayland") {
		if (hasSessionTool(session, "wtype")) {
			const args: string[] = ["wtype"];
			const heldMods: string[] = [];
			for (const rawKey of keys) {
				if (WAYLAND_MODIFIERS.has(rawKey.toLowerCase())) {
					const mod = normalizeWaylandMod(rawKey);
					heldMods.push(mod);
					args.push("-M", mod);
				} else {
					args.push("-k", rawKey);
				}
			}
			for (const mod of heldMods.toReversed()) {
				args.push("-m", mod);
			}
			const res = await exec(args);
			if (res.exitCode === 0) return;
			if (session.env.DISPLAY === undefined || !hasSessionTool(session, "xdotool")) {
				assertLinuxExecSucceeded(res, "hotkey", args);
			}
		}
		if (session.env.DISPLAY !== undefined && hasSessionTool(session, "xdotool")) {
			await execChecked(exec, "hotkey", ["xdotool", "key", "--clearmodifiers", keys.join("+")]);
			return;
		}
		throw new Error("linux_input_unavailable(hotkey): wtype is not available on Wayland");
	}
	await execChecked(exec, "hotkey", ["xdotool", "key", "--clearmodifiers", keys.join("+")]);
}

async function sendWaylandKey(
	ctx: LinuxInputExecutionContext,
	key: string,
	action: "press" | "down" | "up" | "type_text" | "hotkey",
	holdMs?: number,
): Promise<void> {
	const { exec, heldKeys, session } = ctx;
	if (!hasSessionTool(session, "wtype")) {
		throw new Error("linux_input_unavailable(keyboard): wtype is not available on Wayland");
	}
	const isMod = WAYLAND_MODIFIERS.has(key.toLowerCase());
	if (action === "down" && isMod) {
		await execChecked(exec, "keydown", ["wtype", "-M", normalizeWaylandMod(key)]);
		heldKeys.add(key);
		return;
	}
	if (action === "up" && isMod) {
		heldKeys.delete(key);
		await execChecked(exec, "keyup", ["wtype", "-m", normalizeWaylandMod(key)]);
		return;
	}
	if (holdMs !== undefined && holdMs > 0 && isMod) {
		const mod = normalizeWaylandMod(key);
		await execChecked(exec, "keydown", ["wtype", "-M", mod]);
		heldKeys.add(key);
		try {
			await Bun.sleep(holdMs);
		} finally {
			heldKeys.delete(key);
			await execChecked(exec, "keyup", ["wtype", "-m", mod]);
		}
		return;
	}
	await execChecked(exec, "key", ["wtype", "-k", key]);
}

async function setClipboard(ctx: LinuxInputExecutionContext, text: string): Promise<boolean> {
	const { exec, session } = ctx;
	if (session.kind === "wayland" && hasSessionTool(session, "wl-copy")) {
		const wl = await exec(["wl-copy"], { stdin: text, timeoutMs: 2_000 });
		if (wl.exitCode === 0) return true;
	}
	if (
		(session.kind === "x11" ||
			session.env.DISPLAY !== undefined ||
			session.probedTools === undefined) &&
		hasSessionTool(session, "xclip")
	) {
		const xclip = await exec(["xclip", "-selection", "clipboard"], {
			stdin: text,
			timeoutMs: 2_000,
		});
		return xclip.exitCode === 0;
	}
	return false;
}

async function typeUnicodeText(ctx: LinuxInputExecutionContext, text: string): Promise<void> {
	const { exec, session } = ctx;
	if (session.kind === "wayland") {
		if (hasSessionTool(session, "wtype")) {
			const wtype = await exec(["wtype", "--", text]);
			if (wtype.exitCode === 0) return;
		}
		if (await setClipboard(ctx, text)) {
			await sendHotkey(ctx, ["ctrl", "v"]);
			return;
		}
		if (hasSessionTool(session, "ydotool")) {
			await execChecked(exec, "type_text", ["ydotool", "type", "--", text]);
			return;
		}
		throw new Error(
			"linux_input_unavailable(type_text): install wtype or ydotool (with ydotoold) on Wayland",
		);
	}
	if (!/^[\x20-\x7e]+$/u.test(text) && (await setClipboard(ctx, text))) {
		await execChecked(exec, "paste", ["xdotool", "key", "--clearmodifiers", "ctrl+v"]);
		return;
	}
	await execChecked(exec, "type_text", [
		"xdotool",
		"type",
		"--clearmodifiers",
		"--delay",
		"12",
		"--",
		text,
	]);
}

export async function readLinuxPointerLocation(
	exec: ScopedLinuxExec,
	session: DiscoveredLinuxSession,
): Promise<{ readonly x: number; readonly y: number } | undefined> {
	if (session.kind === "wayland") {
		if (!hasSessionTool(session, "hyprctl")) return undefined;
		const hypr = await exec(["hyprctl", "cursorpos"], { timeoutMs: 1_200 });
		if (hypr.exitCode === 0) {
			const match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/u.exec(decodeUtf8(hypr.stdout));
			if (match !== null) {
				return { x: Number(match[1]), y: Number(match[2]) };
			}
		}
		return undefined;
	}
	if (!hasSessionTool(session, "xdotool")) return undefined;
	const res = await exec(["xdotool", "getmouselocation", "--shell"], {
		timeoutMs: 1_500,
	});
	if (res.exitCode !== 0) return undefined;
	const out = decodeUtf8(res.stdout);
	const xMatch = /^X=(\d+)$/mu.exec(out);
	const yMatch = /^Y=(\d+)$/mu.exec(out);
	if (xMatch === null || yMatch === null) return undefined;
	return { x: Number(xMatch[1]), y: Number(yMatch[1]) };
}

export async function executeLinuxPrimitiveStep(
	ctx: LinuxInputExecutionContext,
	step: DeviceActionStep,
): Promise<void> {
	const { exec, heldKeys, resolution, session } = ctx;
	switch (step.kind) {
		case "pointer":
		case "touch": {
			const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);
			if (step.action === "move") {
				await movePointer(ctx, pt.x, pt.y);
			} else if (step.action === "click" || step.action === "tap") {
				if (session.kind === "x11") {
					ctx.onSyntheticPointer(pt);
					await execChecked(exec, "click", [
						"xdotool",
						"mousemove",
						String(pt.x),
						String(pt.y),
						"click",
						"1",
					]);
				} else {
					await movePointer(ctx, pt.x, pt.y);
					await clickButton(ctx, "1");
				}
			} else if (step.action === "right_click" || step.action === "long_press") {
				if (session.kind === "x11") {
					ctx.onSyntheticPointer(pt);
					await execChecked(exec, "right_click", [
						"xdotool",
						"mousemove",
						String(pt.x),
						String(pt.y),
						"click",
						"3",
					]);
				} else {
					await movePointer(ctx, pt.x, pt.y);
					await clickButton(ctx, "3");
				}
			} else if (step.action === "double_click") {
				if (session.kind === "wayland") {
					await movePointer(ctx, pt.x, pt.y);
					await clickButton(ctx, "1");
					await Bun.sleep(70);
					await clickButton(ctx, "1");
				} else {
					ctx.onSyntheticPointer(pt);
					await execChecked(exec, "double_click", [
						"xdotool",
						"mousemove",
						String(pt.x),
						String(pt.y),
						"click",
						"--repeat",
						"2",
						"--delay",
						"70",
						"1",
					]);
				}
			} else if (step.action === "drag" || step.action === "swipe") {
				const end = normalizedToPixel(
					{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
					resolution,
				);
				await movePointer(ctx, pt.x, pt.y);
				if (session.kind === "wayland") {
					if (!hasSessionTool(session, "ydotool")) {
						throw new Error("linux_input_unavailable(drag): ydotool is not available on Wayland");
					}
					await execChecked(exec, "drag_down", ["ydotool", "click", "0x40"]);
					try {
						await Bun.sleep(Math.min(1_000, Math.max(40, step.durationMs ?? 180)));
						await movePointer(ctx, end.x, end.y);
					} finally {
						await execChecked(exec, "drag_up", ["ydotool", "click", "0x80"]);
					}
				} else {
					await execChecked(exec, "drag_down", ["xdotool", "mousedown", "1"]);
					try {
						await Bun.sleep(Math.min(1_000, Math.max(40, step.durationMs ?? 180)));
						await movePointer(ctx, end.x, end.y);
					} finally {
						await execChecked(exec, "drag_up", ["xdotool", "mouseup", "1"]);
					}
				}
			} else if (step.kind === "pointer" && step.action === "scroll") {
				await movePointer(ctx, pt.x, pt.y);
				const button = (step.deltaY ?? 120) >= 0 ? "5" : "4";
				await clickButton(ctx, button);
			}
			return;
		}
		case "keyboard": {
			if (step.action === "type_text" && step.text !== undefined) {
				await typeUnicodeText(ctx, step.text);
				return;
			}
			if (step.action === "hotkey" && step.keys !== undefined && step.keys.length > 0) {
				await sendHotkey(ctx, step.keys);
				return;
			}
			const key = step.key ?? step.keys?.[0];
			if (key === undefined) return;
			if (session.kind === "wayland") {
				await sendWaylandKey(ctx, key, step.action, step.holdMs);
				return;
			}
			if (step.action === "down") {
				await execChecked(exec, "keydown", ["xdotool", "keydown", key]);
				heldKeys.add(key);
			} else if (step.action === "up") {
				heldKeys.delete(key);
				await execChecked(exec, "keyup", ["xdotool", "keyup", key]);
			} else if (step.holdMs !== undefined && step.holdMs > 0) {
				await execChecked(exec, "keydown", ["xdotool", "keydown", key]);
				heldKeys.add(key);
				try {
					await Bun.sleep(step.holdMs);
				} finally {
					heldKeys.delete(key);
					await execChecked(exec, "keyup", ["xdotool", "keyup", key]);
				}
			} else {
				await execChecked(exec, "key", ["xdotool", "key", "--clearmodifiers", key]);
			}
			return;
		}
		case "system": {
			if (step.action === "focus_window" && step.target !== undefined) {
				if (!hasSessionTool(session, "wmctrl")) {
					throw new Error("linux_input_unavailable(focus_window): wmctrl is not installed");
				}
				await execChecked(exec, "focus_window", ["wmctrl", "-a", step.target]);
			} else if (step.action === "launch_app" && step.target !== undefined) {
				await execChecked(exec, "launch_app", [
					"sh",
					"-c",
					`nohup ${step.target} >/dev/null 2>&1 &`,
				]);
			} else if (step.action === "clipboard_set" && step.target !== undefined) {
				const ok = await setClipboard(ctx, step.target);
				if (!ok) {
					throw new Error("linux_input_failed(clipboard_set): install wl-copy or xclip");
				}
			}
			return;
		}
		case "a11y":
		case "gamepad":
		case "wait_ui":
		case "assert_text":
			return;
	}
}
