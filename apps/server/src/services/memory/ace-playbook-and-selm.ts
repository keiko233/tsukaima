/**
 * Literature Basis:
 * - ACE: Agentic Context Engineering (Zhang et al., ICLR 2026, arXiv:2510.04618): Prevents
 *   context collapse from monolithic prompt rewrites by maintaining itemized playbook bullets
 *   with `helpful` / `harmful` counters updated via incremental delta ops (grow-and-refine) in
 *   deterministic KV-cache-safe order (+10.6% avg agent accuracy, -86.9% adaptation latency).
 * - Selm: Self-Evolving Library Management (Hu et al., arXiv:2610.24630, Oct 2026): Tracks
 *   skill confidence & utility scores across categories, retiring persistently failing patterns
 *   into a `graveyard` set that blocks re-insertion until upstream API version changes or TTL
 *   expires.
 */

import { createHash } from "node:crypto";

export interface PlaybookBullet {
	readonly category: string;
	readonly content: string;
	readonly createdAt: string;
	readonly fingerprint: string;
	readonly harmfulCount: number;
	readonly helpfulCount: number;
	readonly id: string;
	readonly scope: string;
	readonly seq: number;
}

export type PlaybookDeltaOp =
	| {
			readonly category: string;
			readonly content: string;
			readonly id: string;
			readonly kind: "add";
			readonly scope: string;
	  }
	| { readonly id: string; readonly kind: "inc_helpful" }
	| { readonly id: string; readonly kind: "inc_harmful" }
	| { readonly id: string; readonly kind: "prune" };

export interface GraveyardEntry {
	readonly apiVersionHash?: string | undefined;
	readonly category: string;
	readonly expiresAtMs: number;
	readonly fingerprint: string;
	readonly reason: string;
}

export function computeSkillFingerprint(category: string, content: string): string {
	const normalized = `${category.trim().toLowerCase()}::${content.trim().toLowerCase().replace(/\s+/gu, " ")}`;
	return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 24);
}

/**
 * Combined ACE itemized playbook + Selm graveyard lifecycle store.
 * Preserves deterministic insertion sequence (`seq`) so rendered prompt prefixes remain KV-cache
 * friendly across turns.
 */
export class AcePlaybookStore {
	private readonly bullets = new Map<string, PlaybookBullet>();
	private readonly graveyard = new Map<string, GraveyardEntry>();
	private nextSeq = 1;

	applyDelta(
		op: PlaybookDeltaOp,
		options?: {
			readonly apiVersionHash?: string | undefined;
			readonly graveyardTtlMs?: number | undefined;
			readonly maxHarmfulNet?: number | undefined;
			readonly nowMs?: number | undefined;
		},
	): { readonly applied: boolean; readonly reason?: string | undefined } {
		const nowMs = options?.nowMs ?? Date.now();
		if (op.kind === "add") {
			const fp = computeSkillFingerprint(op.category, op.content);
			const buried = this.graveyard.get(fp);
			if (buried !== undefined) {
				const sameApi =
					buried.apiVersionHash === undefined || buried.apiVersionHash === options?.apiVersionHash;
				if (sameApi && nowMs < buried.expiresAtMs) {
					return { applied: false, reason: "blocked_by_selm_graveyard" };
				}
				this.graveyard.delete(fp);
			}
			for (const existing of this.bullets.values()) {
				if (existing.fingerprint === fp && existing.scope === op.scope) {
					return { applied: false, reason: "duplicate_fingerprint" };
				}
			}
			this.bullets.set(op.id, {
				category: op.category.trim(),
				content: op.content.trim(),
				createdAt: new Date(nowMs).toISOString(),
				fingerprint: fp,
				harmfulCount: 0,
				helpfulCount: 1,
				id: op.id,
				scope: op.scope,
				seq: this.nextSeq,
			});
			this.nextSeq += 1;
			return { applied: true };
		}

		const current = this.bullets.get(op.id);
		if (current === undefined) {
			return { applied: false, reason: "bullet_not_found" };
		}

		if (op.kind === "inc_helpful") {
			this.bullets.set(op.id, { ...current, helpfulCount: current.helpfulCount + 1 });
			return { applied: true };
		}

		if (op.kind === "inc_harmful") {
			const nextHarmful = current.harmfulCount + 1;
			const maxHarmfulNet = options?.maxHarmfulNet ?? 2;
			if (nextHarmful - current.helpfulCount >= maxHarmfulNet) {
				this.retireToGraveyard(current, "harmful_threshold_exceeded", options);
				return { applied: true, reason: "retired_to_graveyard" };
			}
			this.bullets.set(op.id, { ...current, harmfulCount: nextHarmful });
			return { applied: true };
		}

		this.retireToGraveyard(current, "explicit_prune", options);
		return { applied: true, reason: "retired_to_graveyard" };
	}

	private retireToGraveyard(
		bullet: PlaybookBullet,
		reason: string,
		options?: {
			readonly apiVersionHash?: string | undefined;
			readonly graveyardTtlMs?: number | undefined;
			readonly nowMs?: number | undefined;
		},
	): void {
		const nowMs = options?.nowMs ?? Date.now();
		const ttlMs = options?.graveyardTtlMs ?? 30 * 24 * 60 * 60 * 1_000;
		this.bullets.delete(bullet.id);
		this.graveyard.set(bullet.fingerprint, {
			apiVersionHash: options?.apiVersionHash,
			category: bullet.category,
			expiresAtMs: nowMs + ttlMs,
			fingerprint: bullet.fingerprint,
			reason,
		});
	}

	/**
	 * Utility-aware retrieval (Selm) rendered in deterministic `seq` order (ACE KV-cache safety).
	 */
	selectForCategory(scope: string, category: string, limit = 8): readonly PlaybookBullet[] {
		const scored = Array.from(this.bullets.values())
			.filter((b) => b.scope === scope && b.category === category)
			.map((b) => ({
				bullet: b,
				utility: (b.helpfulCount + 1) / (b.helpfulCount + b.harmfulCount + 2),
			}))
			.toSorted((a, b) => b.utility - a.utility)
			.slice(0, Math.max(1, limit))
			.map((item) => item.bullet);

		// Re-sort selected bullets by immutable `seq` so prompt prefix stays KV-cache stable
		return scored.toSorted((a, b) => a.seq - b.seq);
	}

	graveyardSize(): number {
		return this.graveyard.size;
	}
}
