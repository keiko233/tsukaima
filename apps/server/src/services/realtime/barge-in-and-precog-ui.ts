/**
 * Literature Basis:
 * - Jarvis (Oh & Hiraki, arXiv:2610.07506v1, Oct 2026): Complements existing `tau=2 / rho=6`
 *   deference with a 60s TTL Hand-Raise queue (preferred 10 vs 5 over direct interruption in live
 *   multi-party sessions) and duration-tiered voice barge-in recovery (< 2s replay full, 2-5s
 *   resume truncated sentence, > 5s discard).
 * - PrecogUI (Kang et al., arXiv:2609.36923v1, Sep 2026): Proactive Experience Pool matching
 *   symbolic `(type, bbox)` UI layouts via greedy IoU Dice similarity `2|M| / (|L_t| + |L_m|)`
 *   with exponential staleness decay (+10.6pp perturbed SR) plus a temporary taboo list `F_t`
 *   preventing repeated clicks into pop-ups or unexpected transitions (+6.6pp).
 */

export type BargeInRecoveryAction =
	| { readonly kind: "replay_full"; readonly fullUtterance: string }
	| { readonly kind: "resume_sentence"; readonly remainingText: string }
	| { readonly kind: "discard" };

/**
 * Jarvis duration-tiered voice barge-in recovery policy:
 * - `< 2,000ms` interruption: replay full interrupted utterance
 * - `2,000ms .. 5,000ms`: resume from truncated sentence boundary
 * - `> 5,000ms`: discard stale utterance
 */
export function resolveVoiceBargeInRecovery(input: {
	readonly fullUtterance: string;
	readonly interruptionDurationMs: number;
	readonly spokenCharOffset: number;
}): BargeInRecoveryAction {
	if (input.interruptionDurationMs < 2_000) {
		return { fullUtterance: input.fullUtterance, kind: "replay_full" };
	}
	if (input.interruptionDurationMs <= 5_000) {
		const safeOffset = Math.max(0, Math.min(input.fullUtterance.length, input.spokenCharOffset));
		const remainingText = input.fullUtterance.slice(safeOffset).trim();
		if (remainingText.length === 0) return { kind: "discard" };
		return { kind: "resume_sentence", remainingText };
	}
	return { kind: "discard" };
}

export interface HandRaiseTicket {
	readonly createdAtMs: number;
	readonly expiresAtMs: number;
	readonly groupId: string;
	readonly summary: string;
	readonly ticketId: string;
}

/**
 * Jarvis 60-second TTL Hand-Raise queue for polite multi-party intervention.
 */
export class HandRaiseQueue {
	private readonly tickets = new Map<string, HandRaiseTicket>();
	private readonly ttlMs: number;

	constructor(ttlMs = 60_000) {
		this.ttlMs = Math.max(1_000, ttlMs);
	}

	raise(groupId: string, ticketId: string, summary: string, nowMs = Date.now()): HandRaiseTicket {
		this.pruneExpired(nowMs);
		const ticket: HandRaiseTicket = {
			createdAtMs: nowMs,
			expiresAtMs: nowMs + this.ttlMs,
			groupId,
			summary: summary.trim(),
			ticketId,
		};
		this.tickets.set(ticketId, ticket);
		return ticket;
	}

	acknowledge(ticketId: string, nowMs = Date.now()): HandRaiseTicket | undefined {
		this.pruneExpired(nowMs);
		const ticket = this.tickets.get(ticketId);
		if (ticket !== undefined) this.tickets.delete(ticketId);
		return ticket;
	}

	listActive(groupId: string, nowMs = Date.now()): readonly HandRaiseTicket[] {
		this.pruneExpired(nowMs);
		return Array.from(this.tickets.values()).filter((t) => t.groupId === groupId);
	}

	private pruneExpired(nowMs: number): void {
		for (const [id, ticket] of this.tickets.entries()) {
			if (nowMs >= ticket.expiresAtMs) this.tickets.delete(id);
		}
	}
}

export interface SymbolicUiElement {
	readonly bbox: readonly [number, number, number, number];
	readonly type: string;
}

export interface LayoutExperienceEntry {
	readonly actionKey: string;
	readonly appVersion: string;
	readonly id: string;
	readonly kind: "anomaly_remedy" | "successful_transition";
	readonly layout: readonly SymbolicUiElement[];
	readonly recordedAtMs: number;
	readonly remedyNote: string;
}

export function computeBoxIoU(
	a: readonly [number, number, number, number],
	b: readonly [number, number, number, number],
): number {
	const x1 = Math.max(a[0], b[0]);
	const y1 = Math.max(a[1], b[1]);
	const x2 = Math.min(a[2], b[2]);
	const y2 = Math.min(a[3], b[3]);
	const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
	if (inter <= 0) return 0;
	const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
	const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
	const union = areaA + areaB - inter;
	return union > 0 ? inter / union : 0;
}

/**
 * PrecogUI greedy IoU Dice layout similarity `2|M| / (|L_t| + |L_m|)`.
 */
export function computeSymbolicLayoutDice(
	current: readonly SymbolicUiElement[],
	candidate: readonly SymbolicUiElement[],
	iouThreshold = 0.5,
): number {
	if (current.length === 0 || candidate.length === 0) return 0;
	const used = new Set<number>();
	let matched = 0;

	for (const el of current) {
		let bestIdx = -1;
		let bestIou = iouThreshold;
		for (let i = 0; i < candidate.length; i += 1) {
			if (used.has(i)) continue;
			const other = candidate[i]!;
			if (other.type !== el.type) continue;
			const iou = computeBoxIoU(el.bbox, other.bbox);
			if (iou >= bestIou) {
				bestIou = iou;
				bestIdx = i;
			}
		}
		if (bestIdx !== -1) {
			used.add(bestIdx);
			matched += 1;
		}
	}

	return (2 * matched) / (current.length + candidate.length);
}

/**
 * PrecogUI Proactive Experience Pool + temporary taboo list `F_t` for GUI actuation recovery.
 */
export class PrecogUiExperiencePool {
	private readonly entries: LayoutExperienceEntry[] = [];
	private readonly tabooUntil = new Map<string, number>();

	record(entry: LayoutExperienceEntry): void {
		this.entries.push(entry);
	}

	markTaboo(actionKey: string, durationMs = 30_000, nowMs = Date.now()): void {
		this.tabooUntil.set(actionKey, nowMs + Math.max(1_000, durationMs));
	}

	isTaboo(actionKey: string, nowMs = Date.now()): boolean {
		const until = this.tabooUntil.get(actionKey);
		if (until === undefined) return false;
		if (nowMs >= until) {
			this.tabooUntil.delete(actionKey);
			return false;
		}
		return true;
	}

	match(
		currentLayout: readonly SymbolicUiElement[],
		options?: {
			readonly appVersion?: string | undefined;
			readonly minScore?: number | undefined;
			readonly nowMs?: number | undefined;
		},
	): readonly { readonly entry: LayoutExperienceEntry; readonly score: number }[] {
		const nowMs = options?.nowMs ?? Date.now();
		const minScore = options?.minScore ?? 0.5;
		const halfLifeMs = 14 * 24 * 60 * 60 * 1_000;

		return this.entries
			.filter((e) => !this.isTaboo(e.actionKey, nowMs))
			.map((entry) => {
				const dice = computeSymbolicLayoutDice(currentLayout, entry.layout);
				const ageMs = Math.max(0, nowMs - entry.recordedAtMs);
				const staleness = Math.exp((-Math.LN2 * ageMs) / halfLifeMs);
				const versionFactor =
					options?.appVersion !== undefined && options.appVersion !== entry.appVersion ? 0.5 : 1;
				return { entry, score: dice * staleness * versionFactor };
			})
			.filter((item) => item.score >= minScore)
			.toSorted((a, b) => b.score - a.score);
	}
}
