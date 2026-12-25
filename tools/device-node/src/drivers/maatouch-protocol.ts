/**
 * [LITERATURE-FIRST] Pure-TS MaaTouch Text-Line Protocol Serializer & Slot Tracker (ADR 0018).
 *
 * Implements MaaAssistantArknights/MaaTouch persistent control protocol:
 * `d <slot> <x> <y> <pressure>`, `m <slot> <x> <y> <pressure>`, `u <slot>`, `c` (commit), `r` (reset).
 */

export const MAATOUCH_MAX_SLOTS = 10;
export const MAATOUCH_DEFAULT_PRESSURE = 50;

export class MaaTouchProtocolEncoder {
	readonly #pointerToSlot = new Map<number, number>();
	readonly #usedSlots = new Set<number>();

	get activePointerIds(): readonly number[] {
		return [...this.#pointerToSlot.keys()];
	}

	allocateSlot(pointerId: number): number {
		const existing = this.#pointerToSlot.get(pointerId);
		if (existing !== undefined) return existing;
		for (let slot = 0; slot < MAATOUCH_MAX_SLOTS; slot += 1) {
			if (!this.#usedSlots.has(slot)) {
				this.#pointerToSlot.set(pointerId, slot);
				this.#usedSlots.add(slot);
				return slot;
			}
		}
		throw new Error(`maatouch_slot_exhausted:max_${MAATOUCH_MAX_SLOTS}`);
	}

	encodeTouch(input: {
		readonly phase: "down" | "move" | "up" | "cancel";
		readonly pointerId: number;
		readonly pressure?: number | undefined;
		readonly x: number;
		readonly y: number;
	}): string {
		const px = Math.max(0, Math.round(input.x));
		const py = Math.max(0, Math.round(input.y));
		const pressure = Math.max(
			1,
			Math.min(100, Math.round((input.pressure ?? 1) * MAATOUCH_DEFAULT_PRESSURE)),
		);

		if (input.phase === "down") {
			const slot = this.allocateSlot(input.pointerId);
			return `d ${slot} ${px} ${py} ${pressure}\nc\n`;
		}
		if (input.phase === "move") {
			const slot = this.allocateSlot(input.pointerId);
			return `m ${slot} ${px} ${py} ${pressure}\nc\n`;
		}
		const slot = this.#pointerToSlot.get(input.pointerId);
		if (slot === undefined) return "";
		this.#pointerToSlot.delete(input.pointerId);
		this.#usedSlots.delete(slot);
		return `u ${slot}\nc\n`;
	}

	encodeResetAll(): string {
		this.#pointerToSlot.clear();
		this.#usedSlots.clear();
		return "r\nc\n";
	}
}
