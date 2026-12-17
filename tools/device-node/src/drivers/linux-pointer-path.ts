import type { DeviceActionStep } from "@tsukaima/contracts";
import { planPointerPath, runPointerPath, type PointerPathPlan } from "./pointer-path.ts";
import { hasSessionTool, type ScopedLinuxExec } from "./linux-capture.ts";
import { assertLinuxExecSucceeded } from "./linux-session.ts";
import type { KdeEiInputBackend } from "./kde-ei-input-bridge.ts";
import type { LinuxInputExecutionContext } from "./linux-input.ts";

async function runChecked(
	exec: ScopedLinuxExec,
	action: string,
	command: readonly string[],
): Promise<void> {
	const res = await exec(command);
	assertLinuxExecSucceeded(res, action, command);
}

async function runKdePath(
	kdeEi: KdeEiInputBackend,
	plan: PointerPathPlan,
	onPointer: (point: { readonly x: number; readonly y: number }) => void,
): Promise<void> {
	const first = plan.waypoints[0];
	if (first === undefined) return;
	await kdeEi.execute(["down", String(first.x), String(first.y)]);
	onPointer(first);
	try {
		if (first.holdMs > 0) await Bun.sleep(first.holdMs);
		for (let index = 1; index < plan.waypoints.length; index += 1) {
			const from = plan.waypoints[index - 1];
			const to = plan.waypoints[index];
			if (from === undefined || to === undefined) throw new Error("path_waypoint_missing");
			for (let step = 1; step <= plan.segment.steps; step += 1) {
				const progress = step / plan.segment.steps;
				const x = Math.round(from.x + (to.x - from.x) * progress);
				const y = Math.round(from.y + (to.y - from.y) * progress);
				await kdeEi.execute(["move", String(x), String(y)]);
				onPointer({ x, y });
				await Bun.sleep(plan.segment.stepMs);
			}
			if (to.holdMs > 0) await Bun.sleep(to.holdMs);
		}
	} finally {
		const last = plan.waypoints[plan.waypoints.length - 1];
		if (last !== undefined) {
			await kdeEi.execute(["up", String(last.x), String(last.y)]).catch((error) => {
				console.warn("KDE EIS path release failed", error);
			});
		}
	}
}

export async function executeLinuxPathGesture(
	ctx: LinuxInputExecutionContext,
	step: Extract<DeviceActionStep, { kind: "pointer" | "touch" }>,
): Promise<void> {
	const plan = planPointerPath(step, ctx.resolution);
	if (ctx.session.kind === "wayland" && ctx.kdeEi !== undefined) {
		try {
			await runKdePath(ctx.kdeEi, plan, ctx.onSyntheticPointer);
			return;
		} catch (error) {
			console.warn("KDE EIS input failed; using fallback", error);
		}
	}

	const { exec, session } = ctx;
	const moveTo = async (point: { readonly x: number; readonly y: number }): Promise<void> => {
		ctx.onSyntheticPointer(point);
		if (session.kind === "wayland") {
			if (session.eisSocket !== undefined && hasSessionTool(session, "ei-client")) {
				const eiRes = await exec([
					"ei-client",
					"--socket",
					session.eisSocket,
					"pointer-abs",
					String(point.x),
					String(point.y),
				]);
				if (eiRes.exitCode === 0) return;
			}
			if (!hasSessionTool(session, "ydotool")) {
				throw new Error("linux_input_unavailable(path): ydotool is not available on Wayland");
			}
			await runChecked(exec, "path_move", [
				"ydotool",
				"mousemove",
				"--absolute",
				"-x",
				String(point.x),
				"-y",
				String(point.y),
			]);
			return;
		}
		await runChecked(exec, "path_move", ["xdotool", "mousemove", String(point.x), String(point.y)]);
	};

	const press = async (): Promise<void> => {
		if (session.kind === "wayland") {
			if (!hasSessionTool(session, "ydotool")) {
				throw new Error(
					"linux_input_unavailable(path): ydotool is required to hold a pointer on Wayland",
				);
			}
			await runChecked(exec, "path_down", ["ydotool", "click", "0x40"]);
			return;
		}
		await runChecked(exec, "path_down", ["xdotool", "mousedown", "1"]);
	};

	const release = async (): Promise<void> => {
		if (session.kind === "wayland") {
			await runChecked(exec, "path_up", ["ydotool", "click", "0x80"]);
			return;
		}
		await runChecked(exec, "path_up", ["xdotool", "mouseup", "1"]);
	};

	await runPointerPath(plan, { moveTo, press, release, sleep: (ms) => Bun.sleep(ms) });
}
