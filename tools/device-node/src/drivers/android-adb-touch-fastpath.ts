import {
	CHUNK_POINTER_ID_MIN,
	type DeviceResolution,
	type DisplayRotation,
	type RoutablePointerAction,
} from "@tsukaima/contracts";
import {
	executeAndroidTouchViaAdbCli,
	type PointerOrTouchStep,
	type RequireAdbFn,
} from "./android-adb-touch-cli.ts";
import { AndroidTouchRouter, type TouchTransportChannel } from "./android-touch-router.ts";

export interface TouchTransportConfig {
	readonly rotation?: DisplayRotation | undefined;
	readonly transport: TouchTransportChannel;
}

export interface AndroidTouchFastpathOptions {
	readonly requireAdb: RequireAdbFn;
	readonly touchTransports?: Readonly<Record<string, TouchTransportConfig>> | undefined;
}

interface TransportEntry {
	rotation: DisplayRotation;
	transport: TouchTransportChannel;
}

interface NormPoint {
	readonly xNorm: number;
	readonly yNorm: number;
}

const PRIMARY_POINTER_ID = CHUNK_POINTER_ID_MIN;
const SECONDARY_POINTER_ID = CHUNK_POINTER_ID_MIN + 1;
const clampUnit = (v: number): number => Math.min(1, Math.max(0, v));
const toNorm = (coord: number | undefined): number => clampUnit((coord ?? 500) / 1_000);
const ptr = (
	phase: "down" | "move" | "up",
	xNorm: number,
	yNorm: number,
	pointerId = PRIMARY_POINTER_ID,
): RoutablePointerAction => ({ phase, pointerId, pressure: phase === "up" ? 0 : 1, xNorm, yNorm });

export class AndroidTouchFastpath {
	private readonly heldNorm = new Map<string, NormPoint>();
	private readonly heldPx = new Map<string, { readonly x: number; readonly y: number }>();
	private readonly hoverNorm = new Map<string, NormPoint>();
	private readonly lastResolutions = new Map<string, DeviceResolution>();
	private readonly requireAdb: RequireAdbFn;
	private readonly rotations = new Map<string, DisplayRotation>();
	private readonly routers = new Map<string, AndroidTouchRouter>();
	private readonly transports = new Map<string, TransportEntry>();

	public constructor(options: AndroidTouchFastpathOptions) {
		this.requireAdb = options.requireAdb;
		for (const [serial, config] of Object.entries(options.touchTransports ?? {})) {
			this.attachTransport(serial, config.transport, config.rotation);
		}
	}

	public attachTransport(
		serial: string,
		transport: TouchTransportChannel,
		rotation?: DisplayRotation,
	): void {
		const nextRotation = rotation ?? this.rotations.get(serial) ?? 0;
		this.rotations.set(serial, nextRotation);
		this.transports.set(serial, { rotation: nextRotation, transport });
		this.heldNorm.delete(serial);
		this.hoverNorm.delete(serial);
		this.routers.get(serial)?.setTransport(transport);
	}

	public detachTransport(serial: string): void {
		this.routers.get(serial)?.setTransport(null);
		this.routers.delete(serial);
		this.transports.delete(serial);
		this.heldNorm.delete(serial);
		this.hoverNorm.delete(serial);
	}

	public setDisplayRotation(serial: string, rotation: DisplayRotation): void {
		this.rotations.set(serial, rotation);
		const entry = this.transports.get(serial);
		if (entry !== undefined) entry.rotation = rotation;
		const router = this.routers.get(serial);
		const res = this.lastResolutions.get(serial);
		if (router !== undefined && res !== undefined) {
			void router.setDisplayGeometry({
				nativeHeight: res.height,
				nativeWidth: res.width,
				rotation,
			});
		}
	}

	public inputBackendFor(serial: string): string {
		const entry = this.transports.get(serial);
		return entry !== undefined && entry.transport.isConnected()
			? `${entry.transport.protocol}-touch+a11y`
			: "adb-input+a11y";
	}

	public async executePointerOrTouch(
		serial: string,
		step: PointerOrTouchStep,
		resolution: DeviceResolution,
	): Promise<void> {
		this.lastResolutions.set(serial, resolution);
		const entry = this.transports.get(serial);
		if (entry !== undefined) {
			await this.executeViaRouter(serial, entry, step, resolution);
			return;
		}
		await executeAndroidTouchViaAdbCli({
			heldPx: this.heldPx,
			requireAdb: this.requireAdb,
			resolution,
			serial,
			step,
		});
	}

	private async ensureRouter(
		serial: string,
		entry: TransportEntry,
		resolution: DeviceResolution,
	): Promise<AndroidTouchRouter> {
		const geometry = {
			nativeHeight: resolution.height,
			nativeWidth: resolution.width,
			rotation: entry.rotation,
		};
		let router = this.routers.get(serial);
		if (router === undefined) {
			router = new AndroidTouchRouter(entry.transport, geometry);
			this.routers.set(serial, router);
		} else {
			await router.setDisplayGeometry(geometry);
		}
		return router;
	}

	private async dispatchOrThrow(
		router: AndroidTouchRouter,
		actions: readonly RoutablePointerAction[],
	): Promise<void> {
		const outcome = await router.dispatchPointers(actions);
		if (!outcome.ok) {
			throw new Error(`android_touch_transport_failed:${outcome.code}:${outcome.detail}`);
		}
	}

	private async moveInterpolated(
		router: AndroidTouchRouter,
		from: NormPoint,
		to: NormPoint,
		durationMs: number,
		maxSlices = 24,
	): Promise<void> {
		const slices =
			durationMs > 25 ? Math.min(maxSlices, Math.max(2, Math.round(durationMs / 16))) : 1;
		const delayMs = slices > 1 ? Math.max(1, Math.round(durationMs / slices)) : 0;
		for (let i = 1; i <= slices; i += 1) {
			const t = i / slices;
			const x = clampUnit(from.xNorm + (to.xNorm - from.xNorm) * t);
			const y = clampUnit(from.yNorm + (to.yNorm - from.yNorm) * t);
			await this.dispatchOrThrow(router, [ptr("move", x, y)]);
			if (delayMs > 0 && i < slices) await Bun.sleep(delayMs);
		}
	}

	private async executeViaRouter(
		serial: string,
		entry: TransportEntry,
		step: PointerOrTouchStep,
		resolution: DeviceResolution,
	): Promise<void> {
		const router = await this.ensureRouter(serial, entry, resolution);
		const pos: NormPoint = { xNorm: toNorm(step.x), yNorm: toNorm(step.y) };

		if (step.action === "down") {
			await this.dispatchOrThrow(router, [ptr("down", pos.xNorm, pos.yNorm)]);
			this.heldNorm.set(serial, pos);
			return;
		}
		if (step.action === "move") {
			const held = this.heldNorm.get(serial);
			if (held === undefined) {
				this.hoverNorm.set(serial, pos);
				return;
			}
			await this.moveInterpolated(router, held, pos, step.durationMs ?? 0);
			this.heldNorm.set(serial, pos);
			return;
		}
		if (step.action === "up") {
			await this.dispatchOrThrow(router, [ptr("up", pos.xNorm, pos.yNorm)]);
			this.heldNorm.delete(serial);
			return;
		}

		this.heldNorm.delete(serial);
		if (step.action === "tap" || step.action === "click") {
			await this.dispatchOrThrow(router, [
				ptr("down", pos.xNorm, pos.yNorm),
				ptr("up", pos.xNorm, pos.yNorm),
			]);
		} else if (step.action === "double_click") {
			const tapPair = [ptr("down", pos.xNorm, pos.yNorm), ptr("up", pos.xNorm, pos.yNorm)];
			await this.dispatchOrThrow(router, tapPair);
			await Bun.sleep(60);
			await this.dispatchOrThrow(router, tapPair);
		} else if (step.action === "long_press" || step.action === "right_click") {
			await this.dispatchOrThrow(router, [ptr("down", pos.xNorm, pos.yNorm)]);
			await Bun.sleep(Math.max(0, step.durationMs ?? 650));
			await this.dispatchOrThrow(router, [ptr("up", pos.xNorm, pos.yNorm)]);
		} else if (step.action === "swipe" || step.action === "drag") {
			const end: NormPoint = {
				xNorm: toNorm(step.toX ?? step.x),
				yNorm: toNorm(step.toY ?? step.y),
			};
			const dur = step.durationMs ?? (step.action === "drag" ? 360 : 280);
			await this.dispatchOrThrow(router, [ptr("down", pos.xNorm, pos.yNorm)]);
			if ((step.holdStartMs ?? 0) > 0) await Bun.sleep(step.holdStartMs!);
			await this.moveInterpolated(router, pos, end, dur);
			if ((step.holdEndMs ?? 0) > 0) await Bun.sleep(step.holdEndMs!);
			await this.dispatchOrThrow(router, [ptr("up", end.xNorm, end.yNorm)]);
		} else if (step.action === "path") {
			const waypoints = step.waypoints;
			if (waypoints === undefined || waypoints.length === 0) {
				throw new Error("android_path_requires_waypoints");
			}
			const segDur = step.durationMs ?? 180;
			let cur: NormPoint = { xNorm: toNorm(waypoints[0]!.x), yNorm: toNorm(waypoints[0]!.y) };
			await this.dispatchOrThrow(router, [ptr("down", cur.xNorm, cur.yNorm)]);
			if ((waypoints[0]!.holdMs ?? 0) > 0) await Bun.sleep(waypoints[0]!.holdMs!);
			for (let w = 1; w < waypoints.length; w += 1) {
				const wp = waypoints[w]!;
				const next: NormPoint = { xNorm: toNorm(wp.x), yNorm: toNorm(wp.y) };
				await this.moveInterpolated(router, cur, next, segDur, 16);
				cur = next;
				if ((wp.holdMs ?? 0) > 0) await Bun.sleep(wp.holdMs!);
			}
			await this.dispatchOrThrow(router, [ptr("up", cur.xNorm, cur.yNorm)]);
		} else if (step.kind === "touch" && step.action === "pinch") {
			const scale = step.scale ?? 0.6;
			const dur = step.durationMs ?? 320;
			const startOff = scale >= 1 ? 0.088 : 0.232;
			const endOff =
				scale >= 1
					? Math.min(0.42, startOff * Math.min(3, scale))
					: Math.max(0.025, startOff * Math.max(0.25, scale));
			const slices = Math.min(16, Math.max(2, Math.round(dur / 25)));
			const delayMs = Math.max(1, Math.round(dur / slices));
			const pair = (phase: "down" | "move" | "up", off: number) => [
				ptr(
					phase,
					clampUnit(pos.xNorm - off),
					clampUnit(pos.yNorm - off * 0.5),
					PRIMARY_POINTER_ID,
				),
				ptr(
					phase,
					clampUnit(pos.xNorm + off),
					clampUnit(pos.yNorm + off * 0.5),
					SECONDARY_POINTER_ID,
				),
			];
			await this.dispatchOrThrow(router, pair("down", startOff));
			for (let i = 1; i <= slices; i += 1) {
				await this.dispatchOrThrow(
					router,
					pair("move", startOff + ((endOff - startOff) * i) / slices),
				);
				if (i < slices) await Bun.sleep(delayMs);
			}
			await this.dispatchOrThrow(router, pair("up", endOff));
		} else if (step.kind === "pointer" && step.action === "scroll") {
			const end: NormPoint = {
				xNorm: pos.xNorm,
				yNorm: clampUnit(pos.yNorm - (step.deltaY ?? 240) / 1_000),
			};
			await this.dispatchOrThrow(router, [ptr("down", pos.xNorm, pos.yNorm)]);
			await this.moveInterpolated(router, pos, end, 96, 6);
			await this.dispatchOrThrow(router, [ptr("up", end.xNorm, end.yNorm)]);
		}
	}
}
