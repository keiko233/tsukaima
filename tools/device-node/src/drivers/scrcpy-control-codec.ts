/**
 * [LITERATURE-FIRST] Pure-TS scrcpy Control Protocol Binary Codec (ADR 0018).
 *
 * Implements Genymobile/scrcpy `SC_CONTROL_MSG_TYPE_INJECT_TOUCH_EVENT` (32-byte big-endian)
 * with 64-bit `pointerId`, `videoWidth/videoHeight` validation fields, and `u16` fixed-point
 * pressure. Always emits base `ACTION_DOWN`/`ACTION_MOVE`/`ACTION_UP`/`ACTION_CANCEL` so
 * `scrcpy-server` synthesizes multi-touch pointer indices cleanly (Genymobile/scrcpy#6669).
 */

export const SCRCPY_MSG_INJECT_TOUCH_EVENT = 2;
export const SCRCPY_TOUCH_PACKET_BYTES = 32;

export const ANDROID_MOTION_ACTION_DOWN = 0;
export const ANDROID_MOTION_ACTION_UP = 1;
export const ANDROID_MOTION_ACTION_MOVE = 2;
export const ANDROID_MOTION_ACTION_CANCEL = 3;

export type ScrcpyTouchPhase = "down" | "move" | "up" | "cancel";

export interface ScrcpyInjectTouchPacket {
	readonly actionButton?: number | undefined;
	readonly buttons?: number | undefined;
	readonly phase: ScrcpyTouchPhase;
	readonly pointerId: bigint;
	readonly pressure: number;
	readonly videoHeight: number;
	readonly videoWidth: number;
	readonly x: number;
	readonly y: number;
}

export function phaseToAndroidMotionAction(phase: ScrcpyTouchPhase): number {
	switch (phase) {
		case "down":
			return ANDROID_MOTION_ACTION_DOWN;
		case "up":
			return ANDROID_MOTION_ACTION_UP;
		case "move":
			return ANDROID_MOTION_ACTION_MOVE;
		case "cancel":
			return ANDROID_MOTION_ACTION_CANCEL;
	}
}

export function androidMotionActionToPhase(action: number): ScrcpyTouchPhase | undefined {
	switch (action) {
		case ANDROID_MOTION_ACTION_DOWN:
			return "down";
		case ANDROID_MOTION_ACTION_UP:
			return "up";
		case ANDROID_MOTION_ACTION_MOVE:
			return "move";
		case ANDROID_MOTION_ACTION_CANCEL:
			return "cancel";
		default:
			return undefined;
	}
}

export function encodeScrcpyTouchPacket(packet: ScrcpyInjectTouchPacket): Uint8Array {
	const buf = new ArrayBuffer(SCRCPY_TOUCH_PACKET_BYTES);
	const view = new DataView(buf);
	const clampedPressure = Math.min(1, Math.max(0, packet.pressure));
	const pressureU16 = Math.round(clampedPressure * 0xffff);

	view.setUint8(0, SCRCPY_MSG_INJECT_TOUCH_EVENT);
	view.setUint8(1, phaseToAndroidMotionAction(packet.phase));
	view.setBigInt64(2, packet.pointerId, false);
	view.setInt32(10, Math.round(packet.x), false);
	view.setInt32(14, Math.round(packet.y), false);
	view.setUint16(18, Math.min(0xffff, Math.max(1, Math.round(packet.videoWidth))), false);
	view.setUint16(20, Math.min(0xffff, Math.max(1, Math.round(packet.videoHeight))), false);
	view.setUint16(22, pressureU16, false);
	view.setInt32(24, packet.actionButton ?? 0, false);
	view.setInt32(28, packet.buttons ?? 0, false);

	return new Uint8Array(buf);
}

export function decodeScrcpyTouchPacket(bytes: Uint8Array): ScrcpyInjectTouchPacket {
	if (bytes.byteLength !== SCRCPY_TOUCH_PACKET_BYTES) {
		throw new Error(`invalid_scrcpy_touch_packet_length:${bytes.byteLength}`);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const msgType = view.getUint8(0);
	if (msgType !== SCRCPY_MSG_INJECT_TOUCH_EVENT) {
		throw new Error(`unexpected_scrcpy_msg_type:${msgType}`);
	}
	const phase = androidMotionActionToPhase(view.getUint8(1));
	if (phase === undefined) {
		throw new Error(`unknown_android_motion_action:${view.getUint8(1)}`);
	}
	return {
		actionButton: view.getInt32(24, false),
		buttons: view.getInt32(28, false),
		phase,
		pointerId: view.getBigInt64(2, false),
		pressure: view.getUint16(22, false) / 0xffff,
		videoHeight: view.getUint16(20, false),
		videoWidth: view.getUint16(18, false),
		x: view.getInt32(10, false),
		y: view.getInt32(14, false),
	};
}
