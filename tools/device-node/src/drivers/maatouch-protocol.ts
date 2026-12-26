export interface MaaTouchCommand {
	readonly kind: "down" | "move" | "up" | "commit" | "reset";
	readonly pressure?: number | undefined;
	readonly slot?: number | undefined;
	readonly xPx?: number | undefined;
	readonly yPx?: number | undefined;
}

/**
 * Pure-TypeScript MaaTouch / minitouch command stream encoder.
 * Deliberately omits built-in `w <ms>` waits so pacing remains strictly
 * under caller monotonic clock control (per MaaTouch README guidance).
 */
export function encodeMaaTouchCommand(cmd: MaaTouchCommand): string {
	switch (cmd.kind) {
		case "down": {
			const slot = assertSlot(cmd.slot);
			const x = assertFiniteCoord(cmd.xPx ?? 0, "xPx");
			const y = assertFiniteCoord(cmd.yPx ?? 0, "yPx");
			const p = assertFinitePressure(cmd.pressure ?? 1);
			return `d ${slot} ${x} ${y} ${p}\n`;
		}
		case "move": {
			const slot = assertSlot(cmd.slot);
			const x = assertFiniteCoord(cmd.xPx ?? 0, "xPx");
			const y = assertFiniteCoord(cmd.yPx ?? 0, "yPx");
			const p = assertFinitePressure(cmd.pressure ?? 1);
			return `m ${slot} ${x} ${y} ${p}\n`;
		}
		case "up": {
			const slot = assertSlot(cmd.slot);
			return `u ${slot}\n`;
		}
		case "commit":
			return "c\n";
		case "reset":
			return "r\n";
	}
}

export function encodeMaaTouchBatch(commands: readonly MaaTouchCommand[]): string {
	return commands.map(encodeMaaTouchCommand).join("");
}

function assertSlot(slot: number | undefined): number {
	if (slot === undefined || !Number.isInteger(slot) || slot < 0 || slot > 9) {
		throw new Error(`Invalid MaaTouch slot: ${String(slot)}`);
	}
	return slot;
}

function assertFiniteCoord(value: number, label: string): number {
	if (!Number.isFinite(value)) {
		throw new Error(`Invalid MaaTouch ${label}: ${String(value)}`);
	}
	return Math.max(0, Math.round(value));
}

function assertFinitePressure(pressure: number): number {
	if (!Number.isFinite(pressure)) {
		throw new Error(`Invalid MaaTouch pressure: ${String(pressure)}`);
	}
	return Math.max(1, Math.min(255, Math.round(Math.max(0, Math.min(1, pressure)) * 50)));
}
