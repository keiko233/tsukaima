import {
	MOTOR_DEFAULT_HEARTBEAT_TTL_MS,
	MOTOR_DEFAULT_MAX_HOLD_MS,
	MOTOR_HARD_HEARTBEAT_TTL_MS,
	canonicalizeKeyChord,
	canonicalizeKeyToken,
	isForbiddenKeyChord,
	type SocdPolicy,
} from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] Dead-Man's-Switch InputLeaseWatchdog & Cross-Chunk Chord Guard (ADR 0018).
 *
 * Grounded in OSGuard v2 (arXiv:2606.15034v2), chrome-devtools-mcp #2309, Synapse #2082,
 * and AutoPILOT (arXiv:2611.28202v1):
 * - Separates heartbeat liveness (<= 2000ms TTL) from per-input maxHoldMs (10s default).
 * - Checks live combined held keys across chunk boundaries for destructive chords.
 * - Resolves opposing cardinal directions via configurable SOCD policy.
 * - Atomically releases all keys, mouse buttons, and touch pointerIds on expiry/abort.
 */

const EXTENDED_FORBIDDEN_CHORDS = new Set([
	"alt+f4",
	"q+super",
	"ctrl+w",
	"ctrl+q",
	"ctrl+q+shift",
	"ctrl+shift+w",
	"l+super",
	"alt+backspace+ctrl",
	"alt+ctrl+delete",
]);

const OPPOSING_KEY_PAIRS: readonly (readonly [string, string])[] = [
	["a", "d"],
	["w", "s"],
	["left", "right"],
	["up", "down"],
	["arrowleft", "arrowright"],
	["arrowup", "arrowdown"],
];

export function isDestructiveLiveChord(keys: Iterable<string>): boolean {
	const canonicalTokens: string[] = [];
	for (const key of keys) {
		const tok = canonicalizeKeyToken(key);
		if (tok.length > 0) canonicalTokens.push(tok);
	}
	if (canonicalTokens.length === 0) return false;
	const chord = canonicalizeKeyChord(canonicalTokens.join("+"));
	if (isForbiddenKeyChord(chord) || EXTENDED_FORBIDDEN_CHORDS.has(chord)) {
		return true;
	}
	const tokenSet = new Set(canonicalTokens);
	// Check destructive subset chords even when additional movement keys are held simultaneously.
	if (tokenSet.has("alt") && tokenSet.has("f4")) return true;
	if (tokenSet.has("super") && (tokenSet.has("q") || tokenSet.has("l"))) return true;
	if (tokenSet.has("ctrl") && (tokenSet.has("w") || tokenSet.has("q"))) return true;
	if (tokenSet.has("ctrl") && tokenSet.has("alt")) {
		if (tokenSet.has("delete") || tokenSet.has("backspace")) return true;
		for (let fn = 1; fn <= 12; fn += 1) {
			if (tokenSet.has(`f${fn}`)) return true;
		}
	}
	return false;
}

export type SocdResolution =
	| { readonly ok: true; readonly resolvedKeys: readonly string[]; readonly socdTriggered: boolean }
	| {
			readonly ok: false;
			readonly pair: readonly [string, string];
			readonly reason: "OPPOSING_CHORD";
	  };

export function resolveSocdKeys(
	desiredKeys: readonly string[],
	previouslyHeld: ReadonlySet<string>,
	policy: SocdPolicy,
): SocdResolution {
	const canonical = [...new Set(desiredKeys.map((k) => canonicalizeKeyToken(k)).filter(Boolean))];
	const set = new Set(canonical);
	let socdTriggered = false;

	for (const [a, b] of OPPOSING_KEY_PAIRS) {
		if (!set.has(a) || !set.has(b)) continue;
		socdTriggered = true;
		if (policy === "reject") {
			return { ok: false, pair: [a, b], reason: "OPPOSING_CHORD" };
		}
		if (policy === "neutral") {
			set.delete(a);
			set.delete(b);
		} else {
			// last_input_wins: drop whichever key was already held previously (or keep later in array)
			const aWasHeld = previouslyHeld.has(a);
			const bWasHeld = previouslyHeld.has(b);
			if (aWasHeld && !bWasHeld) {
				set.delete(a);
			} else if (bWasHeld && !aWasHeld) {
				set.delete(b);
			} else if (canonical.lastIndexOf(a) < canonical.lastIndexOf(b)) {
				set.delete(a);
			} else {
				set.delete(b);
			}
		}
	}
	return { ok: true, resolvedKeys: [...set], socdTriggered };
}

export interface ReleasedInputSnapshot {
	readonly keys: readonly string[];
	readonly mouseButtons: number;
	readonly pointerIds: readonly number[];
	readonly reason: string;
}

export interface InputLeaseWatchdogOptions {
	readonly heartbeatTimeoutMs?: number | undefined;
	readonly maxHoldMs?: number | undefined;
	readonly onReleaseAll?: ((snapshot: ReleasedInputSnapshot) => void) | undefined;
}

export class InputLeaseWatchdog {
	readonly #heartbeatTimeoutMs: number;
	readonly #maxHoldMs: number;
	readonly #onReleaseAll?: ((snapshot: ReleasedInputSnapshot) => void) | undefined;

	readonly #heldKeys = new Map<string, number>();
	readonly #heldPointers = new Map<number, number>();
	#heldMouseButtons = 0;
	#mouseButtonsSinceMs = 0;
	#lastHeartbeatMonoMs = 0;

	constructor(options: InputLeaseWatchdogOptions = {}) {
		this.#heartbeatTimeoutMs = Math.min(
			MOTOR_HARD_HEARTBEAT_TTL_MS,
			Math.max(100, Math.trunc(options.heartbeatTimeoutMs ?? MOTOR_DEFAULT_HEARTBEAT_TTL_MS)),
		);
		this.#maxHoldMs = Math.max(500, Math.trunc(options.maxHoldMs ?? MOTOR_DEFAULT_MAX_HOLD_MS));
		this.#onReleaseAll = options.onReleaseAll;
	}

	get heldInputCount(): number {
		const btnCount = this.#heldMouseButtons > 0 ? 1 : 0;
		return this.#heldKeys.size + this.#heldPointers.size + btnCount;
	}

	get heldKeys(): ReadonlySet<string> {
		return new Set(this.#heldKeys.keys());
	}

	get heldPointerIds(): ReadonlySet<number> {
		return new Set(this.#heldPointers.keys());
	}

	get heldMouseButtons(): number {
		return this.#heldMouseButtons;
	}

	renewHeartbeat(nowMonoMs: number): void {
		this.#lastHeartbeatMonoMs = nowMonoMs;
	}

	applyKeyState(
		desiredKeys: readonly string[],
		nowMonoMs: number,
		socdPolicy: SocdPolicy = "last_input_wins",
	):
		| {
				readonly ok: true;
				readonly keysDown: readonly string[];
				readonly keysUp: readonly string[];
				readonly socdTriggered: boolean;
		  }
		| { readonly ok: false; readonly reason: "FORBIDDEN_CHORD" | "OPPOSING_CHORD" } {
		const socd = resolveSocdKeys(desiredKeys, this.heldKeys, socdPolicy);
		if (!socd.ok) return { ok: false, reason: "OPPOSING_CHORD" };

		// Validate combined live set across chunk boundaries before emitting new keydowns.
		const combined = new Set<string>([...this.#heldKeys.keys(), ...socd.resolvedKeys]);
		const targetSet = new Set(socd.resolvedKeys);
		if (isDestructiveLiveChord(targetSet) || isDestructiveLiveChord(combined)) {
			return { ok: false, reason: "FORBIDDEN_CHORD" };
		}

		const keysUp: string[] = [];
		for (const existing of this.#heldKeys.keys()) {
			if (!targetSet.has(existing)) {
				this.#heldKeys.delete(existing);
				keysUp.push(existing);
			}
		}
		const keysDown: string[] = [];
		for (const key of targetSet) {
			if (!this.#heldKeys.has(key)) {
				this.#heldKeys.set(key, nowMonoMs);
				keysDown.push(key);
			}
		}
		this.#lastHeartbeatMonoMs = nowMonoMs;
		return { keysDown, keysUp, ok: true, socdTriggered: socd.socdTriggered };
	}

	applyMouseButtons(mask: number, nowMonoMs: number): void {
		if (mask !== 0 && this.#heldMouseButtons === 0) {
			this.#mouseButtonsSinceMs = nowMonoMs;
		} else if (mask === 0) {
			this.#mouseButtonsSinceMs = 0;
		}
		this.#heldMouseButtons = mask;
		this.#lastHeartbeatMonoMs = nowMonoMs;
	}

	trackPointer(
		pointerId: number,
		phase: "down" | "move" | "up" | "cancel",
		nowMonoMs: number,
	): void {
		if (phase === "down" || phase === "move") {
			if (!this.#heldPointers.has(pointerId)) {
				this.#heldPointers.set(pointerId, nowMonoMs);
			}
		} else {
			this.#heldPointers.delete(pointerId);
		}
		this.#lastHeartbeatMonoMs = nowMonoMs;
	}

	tick(nowMonoMs: number): ReleasedInputSnapshot | undefined {
		if (this.heldInputCount === 0) return undefined;
		if (nowMonoMs - this.#lastHeartbeatMonoMs > this.#heartbeatTimeoutMs) {
			return this.releaseAll("heartbeat_ttl_expired");
		}
		const expiredKeys: string[] = [];
		for (const [k, startedAt] of this.#heldKeys) {
			if (nowMonoMs - startedAt > this.#maxHoldMs) expiredKeys.push(k);
		}
		const expiredPointers: number[] = [];
		for (const [p, startedAt] of this.#heldPointers) {
			if (nowMonoMs - startedAt > this.#maxHoldMs) expiredPointers.push(p);
		}
		const mouseExpired =
			this.#heldMouseButtons !== 0 && nowMonoMs - this.#mouseButtonsSinceMs > this.#maxHoldMs;
		if (expiredKeys.length > 0 || expiredPointers.length > 0 || mouseExpired) {
			return this.releaseAll("max_hold_duration_exceeded");
		}
		return undefined;
	}

	releaseAll(reason: string): ReleasedInputSnapshot {
		const snapshot: ReleasedInputSnapshot = {
			keys: [...this.#heldKeys.keys()],
			mouseButtons: this.#heldMouseButtons,
			pointerIds: [...this.#heldPointers.keys()],
			reason,
		};
		this.#heldKeys.clear();
		this.#heldPointers.clear();
		this.#heldMouseButtons = 0;
		this.#mouseButtonsSinceMs = 0;
		if (snapshot.keys.length > 0 || snapshot.mouseButtons !== 0 || snapshot.pointerIds.length > 0) {
			this.#onReleaseAll?.(snapshot);
		}
		return snapshot;
	}
}
