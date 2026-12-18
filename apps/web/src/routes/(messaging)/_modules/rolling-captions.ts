/**
 * Pure 3-row rolling caption reducer for the Realtime Co-Pilot live transcript.
 *
 * Each incoming caption event is a single delta (`{ text, source?, interim? }`). Finalized
 * deltas append to the current row while the speaker is unchanged, the post-append word count
 * stays within `MAX_WORDS_PER_ROW`, and the gap since the row's last update is under
 * `MAX_MERGE_GAP_MS`. Interim deltas instead replace the in-progress tail of the current row
 * and never split it. Older rows are evicted so at most `MAX_ROWS` are retained. `nowMs` is
 * injected by the caller so this module never reads the clock, and every update returns new
 * immutable state.
 */

export const MAX_ROWS = 3;
export const MAX_WORDS_PER_ROW = 13;
export const MAX_MERGE_GAP_MS = 900;

export type CaptionSource = "user" | "model";

export interface CaptionEvent {
	readonly text: string;
	readonly source?: CaptionSource;
	readonly interim?: boolean;
}

export interface CaptionRow {
	readonly source: CaptionSource;
	/** Finalized text committed to this row. */
	readonly text: string;
	/** In-progress interim tail not yet committed; empty when there is none. */
	readonly interim: string;
	readonly updatedAtMs: number;
}

export interface RollingCaptionsState {
	readonly rows: readonly CaptionRow[];
}

// Matches either a single CJK ideograph (each counts as one word) or a run of non-space,
// non-ideograph characters (each run counts as one word).
const WORD_TOKEN_PATTERN =
	/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[^\s\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu;

export function countCaptionWords(text: string): number {
	const matches = text.match(WORD_TOKEN_PATTERN);
	return matches === null ? 0 : matches.length;
}

function joinText(...parts: readonly string[]): string {
	return parts
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.join(" ");
}

/** The full display text for a row: committed text followed by any in-progress interim tail. */
export function captionRowText(row: CaptionRow): string {
	return joinText(row.text, row.interim);
}

export function createRollingCaptions(): RollingCaptionsState {
	return { rows: [] };
}

export function applyCaption(
	state: RollingCaptionsState,
	event: CaptionEvent,
	nowMs: number,
): RollingCaptionsState {
	const source = event.source ?? "model";
	if (event.interim === true) {
		return applyInterim(state, source, event.text, nowMs);
	}
	return applyFinalized(state, source, event.text, nowMs);
}

function applyInterim(
	state: RollingCaptionsState,
	source: CaptionSource,
	text: string,
	nowMs: number,
): RollingCaptionsState {
	const last = state.rows[state.rows.length - 1];
	// Interim deltas only ever refine the in-progress tail of the current row; they never start
	// a new row for length or timing reasons.
	if (last === undefined) {
		return { rows: [{ source, text: "", interim: text, updatedAtMs: nowMs }] };
	}
	const nextRow: CaptionRow = {
		source: last.text.length === 0 ? source : last.source,
		text: last.text,
		interim: text,
		updatedAtMs: nowMs,
	};
	return { rows: [...state.rows.slice(0, -1), nextRow] };
}

function applyFinalized(
	state: RollingCaptionsState,
	source: CaptionSource,
	text: string,
	nowMs: number,
): RollingCaptionsState {
	const last = state.rows[state.rows.length - 1];
	if (last === undefined) {
		return { rows: [{ source, text: joinText(text), interim: "", updatedAtMs: nowMs }] };
	}
	const existingWords = countCaptionWords(last.text) + countCaptionWords(last.interim);
	const incomingWords = countCaptionWords(text);
	const sameSpeaker = last.source === source;
	const withinBudget = existingWords + incomingWords <= MAX_WORDS_PER_ROW;
	const withinGap = nowMs - last.updatedAtMs < MAX_MERGE_GAP_MS;
	if (sameSpeaker && withinBudget && withinGap) {
		const merged: CaptionRow = {
			source,
			text: joinText(last.text, text),
			interim: "",
			updatedAtMs: nowMs,
		};
		return { rows: [...state.rows.slice(0, -1), merged] };
	}
	// Start a new row, first finalizing the previous row's pending interim tail.
	const finalizedLast: CaptionRow = {
		...last,
		text: joinText(last.text, last.interim),
		interim: "",
	};
	const nextRow: CaptionRow = { source, text: joinText(text), interim: "", updatedAtMs: nowMs };
	const rows = [...state.rows.slice(0, -1), finalizedLast, nextRow];
	return { rows: rows.slice(-MAX_ROWS) };
}
