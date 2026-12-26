export const SCRCPY_MSG_INJECT_TOUCH_EVENT = 2;
export const SCRCPY_TOUCH_PACKET_BYTES = 32;

export const ANDROID_MOTION_ACTION = {
	CANCEL: 3,
	DOWN: 0,
	MOVE: 2,
	UP: 1,
} as const;

export type AndroidMotionAction =
	(typeof ANDROID_MOTION_ACTION)[keyof typeof ANDROID_MOTION_ACTION];

export interface ScrcpyTouchEvent {
	readonly action: AndroidMotionAction;
	readonly actionButton?: number | undefined;
	readonly buttons?: number | undefined;
	readonly nativeHeight: number;
	readonly nativeWidth: number;
	readonly pointerId: bigint;
	readonly pressure: number;
	readonly xPx: number;
	readonly yPx: number;
}

const MAX_UINT16 = 0xffff;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;

/**
 * Pure-TypeScript 32-byte big-endian scrcpy v3 INJECT_TOUCH_EVENT encoder.
 *
 * Layout (32 bytes):
 * [0]      uint8   type = 2 (INJECT_TOUCH_EVENT)
 * [1]      uint8   action (0=DOWN, 1=UP, 2=MOVE, 3=CANCEL)
 * [2..9]   uint64  pointerId (BE; supports scrcpy -1/-2 two's-complement special IDs)
 * [10..13] int32   x (BE, scaled to screenWidth if nativeWidth > 65535)
 * [14..17] int32   y (BE, scaled to screenHeight if nativeHeight > 65535)
 * [18..19] uint16  screenWidth (BE, 1..65535)
 * [20..21] uint16  screenHeight (BE, 1..65535)
 * [22..23] uint16  pressure (u16 fixed-point 0..65535; forced to 0 on UP/CANCEL)
 * [24..27] uint32  actionButton (BE)
 * [28..31] uint32  buttons (BE)
 */
export function encodeScrcpyTouchEvent(event: ScrcpyTouchEvent): Uint8Array {
	if (
		!Number.isFinite(event.nativeWidth) ||
		!Number.isFinite(event.nativeHeight) ||
		event.nativeWidth < 1 ||
		event.nativeHeight < 1
	) {
		throw new Error(
			`Invalid scrcpy screen dimensions: ${String(event.nativeWidth)}x${String(event.nativeHeight)}`,
		);
	}
	if (!Number.isFinite(event.xPx) || !Number.isFinite(event.yPx)) {
		throw new Error(
			`Invalid scrcpy touch coordinates: (${String(event.xPx)}, ${String(event.yPx)})`,
		);
	}
	if (!Number.isFinite(event.pressure)) {
		throw new Error(`Invalid scrcpy touch pressure: ${String(event.pressure)}`);
	}
	if (event.pointerId < -2n || event.pointerId > MAX_UINT64) {
		throw new Error(`Out-of-range scrcpy pointerId: ${String(event.pointerId)}`);
	}

	const rawW = Math.round(event.nativeWidth);
	const rawH = Math.round(event.nativeHeight);
	const screenW = Math.max(1, Math.min(MAX_UINT16, rawW));
	const screenH = Math.max(1, Math.min(MAX_UINT16, rawH));

	const scaledX =
		rawW > MAX_UINT16 && rawW > 1
			? Math.round((Math.max(0, Math.min(rawW - 1, event.xPx)) * (screenW - 1)) / (rawW - 1))
			: Math.round(event.xPx);
	const scaledY =
		rawH > MAX_UINT16 && rawH > 1
			? Math.round((Math.max(0, Math.min(rawH - 1, event.yPx)) * (screenH - 1)) / (rawH - 1))
			: Math.round(event.yPx);

	const xClamped = Math.max(0, Math.min(screenW - 1, scaledX));
	const yClamped = Math.max(0, Math.min(screenH - 1, scaledY));

	const isRelease =
		event.action === ANDROID_MOTION_ACTION.UP || event.action === ANDROID_MOTION_ACTION.CANCEL;
	const clampedPressure = isRelease ? 0 : Math.max(0, Math.min(1, event.pressure));
	const pressureU16 = Math.round(clampedPressure * MAX_UINT16);

	const buf = new Uint8Array(SCRCPY_TOUCH_PACKET_BYTES);
	const view = new DataView(buf.buffer);

	view.setUint8(0, SCRCPY_MSG_INJECT_TOUCH_EVENT);
	view.setUint8(1, event.action);
	view.setBigUint64(2, BigInt.asUintN(64, event.pointerId), false);
	view.setInt32(10, xClamped, false);
	view.setInt32(14, yClamped, false);
	view.setUint16(18, screenW, false);
	view.setUint16(20, screenH, false);
	view.setUint16(22, pressureU16, false);
	view.setUint32(24, (event.actionButton ?? 0) >>> 0, false);
	view.setUint32(28, (event.buttons ?? 0) >>> 0, false);

	return buf;
}

export function decodeScrcpyTouchEvent(packet: Uint8Array): ScrcpyTouchEvent {
	if (packet.byteLength !== SCRCPY_TOUCH_PACKET_BYTES) {
		throw new Error(
			`Expected ${SCRCPY_TOUCH_PACKET_BYTES}-byte scrcpy touch packet, got ${packet.byteLength}`,
		);
	}
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	const msgType = view.getUint8(0);
	if (msgType !== SCRCPY_MSG_INJECT_TOUCH_EVENT) {
		throw new Error(`Unexpected scrcpy message type: ${msgType}`);
	}
	const rawAction = view.getUint8(1);
	if (rawAction > 3) {
		throw new Error(`Invalid Android MotionEvent action: ${rawAction}`);
	}

	return {
		action: rawAction as AndroidMotionAction,
		actionButton: view.getUint32(24, false),
		buttons: view.getUint32(28, false),
		nativeHeight: view.getUint16(20, false),
		nativeWidth: view.getUint16(18, false),
		pointerId: view.getBigUint64(2, false),
		pressure: view.getUint16(22, false) / MAX_UINT16,
		xPx: view.getInt32(10, false),
		yPx: view.getInt32(14, false),
	};
}
