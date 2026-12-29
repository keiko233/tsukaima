/**
 * The host clips tool arguments and output to a fixed length and marks the cut with `…`, so the
 * JSON shown in a run ledger is often incomplete and `JSON.parse` rejects it.
 */
function looksClippedJson(text: string): boolean {
	return text.endsWith("…") && /^(?:\{\s*["}]|\[\s*["{[\d\]-])/u.test(text);
}

function isJsonContainer(text: string): boolean {
	if (!text.startsWith("{") && !text.startsWith("[")) return false;
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Re-indent JSON by scanning it rather than round-tripping through `JSON.parse`, which keeps
 * large integer ids exact and also works on clipped input.
 */
function reindent(text: string): string {
	let out = "";
	let depth = 0;
	let inString = false;
	let escaped = false;
	const newline = () => `\n${"  ".repeat(depth)}`;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (inString) {
			out += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			out += char;
		} else if (char === "{" || char === "[") {
			let next = index + 1;
			while (/\s/u.test(text[next] ?? "")) next += 1;
			if (text[next] === (char === "{" ? "}" : "]")) {
				out += `${char}${text[next]}`;
				index = next;
				continue;
			}
			depth += 1;
			out += `${char}${newline()}`;
		} else if (char === "}" || char === "]") {
			depth = Math.max(0, depth - 1);
			out += `${newline()}${char}`;
		} else if (char === ",") {
			out += `,${newline()}`;
		} else if (char === ":") {
			out += ": ";
		} else if (!/\s/u.test(char)) {
			out += char;
		}
	}
	return out;
}

/** Indented form of a JSON object or array, or `null` when the text is not one. */
export function formatJson(text: string): string | null {
	const trimmed = text.trim();
	if (!isJsonContainer(trimmed) && !looksClippedJson(trimmed)) return null;
	return reindent(trimmed);
}

/** The first string property of a clipped JSON object, for a one-line preview. */
export function firstClippedString(text: string): string | null {
	const trimmed = text.trim();
	if (!looksClippedJson(trimmed)) return null;
	const match = /:\s*"((?:[^"\\]|\\.)*)/u.exec(trimmed);
	if (match?.[1] === undefined) return null;
	return match[1].replaceAll(/\\[nrt]/gu, " ").replaceAll(/\\(["\\/])/gu, "$1");
}
