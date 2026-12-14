const STRONG_SENTENCE_END = new Set(["。", "！", "？", ".", "!", "?", "\n", "；", ";"]);
const SOFT_CLAUSE_END = new Set(["，", ",", "：", ":", "、"]);

function isAsciiDigit(ch: string | undefined): boolean {
	return ch !== undefined && ch >= "0" && ch <= "9";
}

/**
 * Incremental punctuation sentence splitter for low-latency streaming LLM -> TTS pipelines.
 *
 * Strips `<think>...</think>` blocks on the fly, avoids splitting decimal numbers (`3.14`),
 * coalesces ultra-short (`< minChars`) interjections with the next clause, and breaks long
 * run-on clauses (`>= softSplitChars`) at comma/colon boundaries so first-audio latency stays low.
 */
export class IncrementalSentenceSplitter {
	readonly #minChars: number;
	readonly #softSplitChars: number;
	#buffer = "";
	#insideThink = false;
	#rawStreamBuffer = "";

	constructor(options?: {
		readonly minChars?: number | undefined;
		readonly softSplitChars?: number | undefined;
	}) {
		this.#minChars = Math.max(1, options?.minChars ?? 6);
		this.#softSplitChars = Math.max(20, options?.softSplitChars ?? 72);
	}

	push(delta: string): string[] {
		if (delta.length === 0) return [];
		this.#rawStreamBuffer += delta;
		this.#drainThinkFilter();
		return this.#extractReadySentences();
	}

	flush(): string[] {
		this.#drainThinkFilter(true);
		const out = this.#extractReadySentences();
		const rest = this.#buffer.trim();
		this.#buffer = "";
		if (rest.length > 0) {
			out.push(rest);
		}
		return out;
	}

	reset(): void {
		this.#buffer = "";
		this.#insideThink = false;
		this.#rawStreamBuffer = "";
	}

	#drainThinkFilter(final = false): void {
		while (this.#rawStreamBuffer.length > 0) {
			if (this.#insideThink) {
				const closeIdx = this.#rawStreamBuffer.toLowerCase().indexOf("</think>");
				if (closeIdx < 0) {
					if (final) {
						this.#rawStreamBuffer = "";
					} else if (this.#rawStreamBuffer.length > 8) {
						this.#rawStreamBuffer = this.#rawStreamBuffer.slice(-8);
					}
					return;
				}
				this.#rawStreamBuffer = this.#rawStreamBuffer.slice(closeIdx + "</think>".length);
				this.#insideThink = false;
				continue;
			}

			const lower = this.#rawStreamBuffer.toLowerCase();
			const openIdx = lower.indexOf("<think>");
			if (openIdx < 0) {
				if (!final) {
					const partialIdx = lower.lastIndexOf("<");
					if (partialIdx >= 0 && "<think>".startsWith(lower.slice(partialIdx))) {
						this.#buffer += this.#rawStreamBuffer.slice(0, partialIdx);
						this.#rawStreamBuffer = this.#rawStreamBuffer.slice(partialIdx);
						return;
					}
				}
				this.#buffer += this.#rawStreamBuffer;
				this.#rawStreamBuffer = "";
				return;
			}
			this.#buffer += this.#rawStreamBuffer.slice(0, openIdx);
			this.#rawStreamBuffer = this.#rawStreamBuffer.slice(openIdx + "<think>".length);
			this.#insideThink = true;
		}
	}

	#extractReadySentences(): string[] {
		const emitted: string[] = [];
		let scanFrom = 0;

		while (scanFrom < this.#buffer.length) {
			let splitAt = -1;
			for (let i = scanFrom; i < this.#buffer.length; i += 1) {
				const ch = this.#buffer[i]!;
				const prev = i > 0 ? this.#buffer[i - 1] : undefined;
				const next = i + 1 < this.#buffer.length ? this.#buffer[i + 1] : undefined;

				if (ch === "." && isAsciiDigit(prev) && (next === undefined || isAsciiDigit(next))) {
					continue;
				}
				if (STRONG_SENTENCE_END.has(ch)) {
					// Consume repeated trailing punctuation like "?!" or "..."
					let end = i;
					while (
						end + 1 < this.#buffer.length &&
						(STRONG_SENTENCE_END.has(this.#buffer[end + 1]!) ||
							this.#buffer[end + 1] === '"' ||
							this.#buffer[end + 1] === "”" ||
							this.#buffer[end + 1] === "’")
					) {
						end += 1;
					}
					const candidate = this.#buffer.slice(0, end + 1).trim();
					if (candidate.length >= this.#minChars) {
						splitAt = end + 1;
						break;
					}
					i = end;
					continue;
				}
				if (i + 1 >= this.#softSplitChars && SOFT_CLAUSE_END.has(ch)) {
					const candidate = this.#buffer.slice(0, i + 1).trim();
					if (candidate.length >= this.#minChars) {
						splitAt = i + 1;
						break;
					}
				}
			}

			if (splitAt < 0) break;
			const sentence = this.#buffer.slice(0, splitAt).trim();
			this.#buffer = this.#buffer.slice(splitAt);
			scanFrom = 0;
			if (sentence.length > 0) {
				emitted.push(sentence);
			}
		}

		return emitted;
	}
}
