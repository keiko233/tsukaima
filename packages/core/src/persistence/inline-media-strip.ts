/**
 * Minimum inline base64 string length (~12 KiB of decoded binary bytes at 16,384 base64 chars)
 * above which history compaction and snapshot persistence replace inline media payloads with a
 * compact text placeholder while preserving surrounding `[image mediaId=...]` reference text.
 */
export const DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES = 16 * 1024;

const INLINE_MEDIA_TYPES = new Set(["audio", "document", "image", "video"]);
const MEDIA_MARKERS = ['"data"', '"image"', '"audio"', '"video"', '"document"'];

export interface StripInlineMediaResult {
	readonly changed: boolean;
	readonly replacedCount: number;
	readonly savedBytes: number;
	readonly value: unknown;
}

export interface InlineMediaReplacement {
	readonly replacement: Record<string, unknown>;
	readonly savedBytes: number;
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return false;
	return typeof (value as { readonly toJSON?: unknown }).toJSON !== "function";
}

export function hasMediaMarker(json: string): boolean {
	for (const marker of MEDIA_MARKERS) {
		if (json.includes(marker)) return true;
	}
	return false;
}

function formatOmittedNote(kind: string, mimeType: unknown, base64Length: number): string {
	const mime =
		typeof mimeType === "string" && mimeType.length > 0 ? mimeType : "application/octet-stream";
	const approxKb = Math.max(1, Math.round((base64Length * 3) / 4 / 1024));
	return `[inline ${kind} omitted during history compaction: ${mime}, ~${approxKb}KB]`;
}

/**
 * Replaces a single oversized inline base64 media node with a compact text placeholder.
 * Returns `undefined` when the node does not carry oversized inline media data.
 */
export function replaceInlineMediaNode(
	node: unknown,
	minBytes = DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
): InlineMediaReplacement | undefined {
	if (!isPlainJsonObject(node)) return undefined;
	const kind = typeof node.type === "string" ? node.type : undefined;
	if (kind === undefined || !INLINE_MEDIA_TYPES.has(kind)) return undefined;

	const source = node.source;
	if (
		isPlainJsonObject(source) &&
		source.type === "data" &&
		typeof source.value === "string" &&
		source.value.length >= minBytes
	) {
		const note = formatOmittedNote(kind, source.mimeType, source.value.length);
		return {
			replacement: { content: note, type: "text" },
			savedBytes: Math.max(0, source.value.length - note.length),
		};
	}
	if (typeof node.data === "string" && node.data.length >= minBytes) {
		const note = formatOmittedNote(kind, node.mimeType, node.data.length);
		return {
			replacement: { text: note, type: "text" },
			savedBytes: Math.max(0, node.data.length - note.length),
		};
	}
	return undefined;
}

export function stripInlineMediaData(
	input: unknown,
	minBytes = DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
): StripInlineMediaResult {
	let replacedCount = 0;
	let savedBytes = 0;
	const ancestors = new WeakSet<object>();

	const walk = (node: unknown): unknown => {
		if (Array.isArray(node)) {
			if (ancestors.has(node)) return node;
			ancestors.add(node);
			try {
				let next: unknown[] | undefined;
				for (let index = 0; index < node.length; index += 1) {
					const item = node[index];
					const walked = walk(item);
					if (walked !== item && next === undefined) {
						next = node.slice(0, index);
					}
					if (next !== undefined) next.push(walked);
				}
				return next ?? node;
			} finally {
				ancestors.delete(node);
			}
		}
		if (!isPlainJsonObject(node)) return node;
		if (ancestors.has(node)) return node;

		const replaced = replaceInlineMediaNode(node, minBytes);
		if (replaced !== undefined) {
			replacedCount += 1;
			savedBytes += replaced.savedBytes;
			return replaced.replacement;
		}

		ancestors.add(node);
		try {
			let copy: Record<string, unknown> | undefined;
			const keys = Object.keys(node);
			for (let index = 0; index < keys.length; index += 1) {
				const key = keys[index]!;
				const val = node[key];
				const walked = walk(val);
				if (walked !== val && copy === undefined) {
					copy = {};
					for (let prev = 0; prev < index; prev += 1) {
						const prevKey = keys[prev]!;
						copy[prevKey] = node[prevKey];
					}
				}
				if (copy !== undefined) copy[key] = walked;
			}
			return copy ?? node;
		} finally {
			ancestors.delete(node);
		}
	};

	const value = walk(input);
	return {
		changed: replacedCount > 0,
		replacedCount,
		savedBytes,
		value,
	};
}

interface UnsettledSessionScope {
	readonly minAppliedAt: number | undefined;
	readonly protectedMessageIds: ReadonlySet<string>;
	readonly unsettledInputIds: ReadonlySet<string>;
}

function inspectUnsettledSessionScope(
	session: Record<string, unknown>,
): UnsettledSessionScope | undefined {
	const rawInputs = session.inputs;
	if (!Array.isArray(rawInputs) || rawInputs.length === 0) return undefined;

	const unsettledInputIds = new Set<string>();
	let minAppliedAt: number | undefined;

	for (const entry of rawInputs) {
		if (!isPlainJsonObject(entry) || typeof entry.inputId !== "string") continue;
		if (entry.status === "pending" || entry.status === "applied") {
			unsettledInputIds.add(entry.inputId);
			if (entry.status === "applied") {
				const appliedAt =
					typeof entry.appliedAt === "number" &&
					Number.isInteger(entry.appliedAt) &&
					entry.appliedAt >= 0
						? entry.appliedAt
						: 0;
				minAppliedAt = minAppliedAt === undefined ? appliedAt : Math.min(minAppliedAt, appliedAt);
			}
		}
	}
	if (unsettledInputIds.size === 0) return undefined;

	let added = true;
	while (added) {
		added = false;
		for (const entry of rawInputs) {
			if (!isPlainJsonObject(entry) || typeof entry.inputId !== "string") continue;
			if (
				entry.status === "joined" &&
				typeof entry.into === "string" &&
				unsettledInputIds.has(entry.into) &&
				!unsettledInputIds.has(entry.inputId)
			) {
				unsettledInputIds.add(entry.inputId);
				added = true;
			}
		}
	}

	const protectedMessageIds = new Set<string>();
	for (const inputId of unsettledInputIds) {
		protectedMessageIds.add(`user-${inputId}`);
		protectedMessageIds.add(`operator-${inputId}`);
		protectedMessageIds.add(`operator-${inputId}:media`);
	}

	return { minAppliedAt, protectedMessageIds, unsettledInputIds };
}

function stripArrayWithPredicate(
	items: readonly unknown[],
	shouldKeep: (item: unknown, index: number) => boolean,
	stripChild: (item: unknown) => unknown,
): readonly unknown[] {
	let next: unknown[] | undefined;
	for (let index = 0; index < items.length; index += 1) {
		const item = items[index];
		const walked = shouldKeep(item, index) ? item : stripChild(item);
		if (walked !== item && next === undefined) {
			next = items.slice(0, index);
		}
		if (next !== undefined) next.push(walked);
	}
	return next ?? items;
}

/**
 * Structure-aware snapshot media stripper for `@tanstack/ai-harness` log snapshots:
 * strips oversized inline base64 media across `reduced` and settled session history (`inputs`,
 * `messages`, `transcript`, `toolResults`) while keeping in-flight (`pending`, `applied`, and
 * `joined`-into-active) inputs and active turn messages intact for crash/restart recovery and
 * idempotent retry admission checks.
 */
export function stripSnapshotStateInlineMedia(
	state: unknown,
	minBytes = DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
): StripInlineMediaResult {
	if (!isPlainJsonObject(state) || !Array.isArray(state.sessions)) {
		return stripInlineMediaData(state, minBytes);
	}

	let replacedCount = 0;
	let savedBytes = 0;

	const stripNode = (node: unknown): unknown => {
		const res = stripInlineMediaData(node, minBytes);
		if (res.changed) {
			replacedCount += res.replacedCount;
			savedBytes += res.savedBytes;
		}
		return res.value;
	};

	const stripSession = (session: Record<string, unknown>): Record<string, unknown> => {
		const scope = inspectUnsettledSessionScope(session);
		if (scope === undefined) {
			return stripNode(session) as Record<string, unknown>;
		}

		const rawMessages = Array.isArray(session.messages) ? session.messages : undefined;
		const rawTranscript = Array.isArray(session.transcript) ? session.transcript : undefined;
		const transcriptLen = rawTranscript?.length ?? rawMessages?.length ?? 0;
		const modelStart =
			typeof session.modelStart === "number" &&
			Number.isInteger(session.modelStart) &&
			session.modelStart >= 0
				? session.modelStart
				: 0;
		const shared = rawMessages === undefined ? 0 : Math.max(0, rawMessages.length - modelStart);
		const tailStart = Math.max(0, transcriptLen - shared);

		const isProtectedMessageId = (msg: unknown): boolean =>
			isPlainJsonObject(msg) && typeof msg.id === "string" && scope.protectedMessageIds.has(msg.id);

		let copy: Record<string, unknown> | undefined;
		const keys = Object.keys(session);
		for (let index = 0; index < keys.length; index += 1) {
			const key = keys[index]!;
			const val = session[key];
			let walked: unknown = val;

			if (key === "inputs" && Array.isArray(val)) {
				walked = stripArrayWithPredicate(
					val,
					(inp) =>
						isPlainJsonObject(inp) &&
						typeof inp.inputId === "string" &&
						scope.unsettledInputIds.has(inp.inputId),
					stripNode,
				);
			} else if (key === "toolResults" && scope.minAppliedAt !== undefined) {
				walked = val;
			} else if (key === "transcript" && Array.isArray(val)) {
				walked = stripArrayWithPredicate(
					val,
					(msg, msgIdx) =>
						isProtectedMessageId(msg) ||
						(scope.minAppliedAt !== undefined && msgIdx >= scope.minAppliedAt),
					stripNode,
				);
			} else if (key === "messages" && Array.isArray(val)) {
				walked = stripArrayWithPredicate(
					val,
					(msg, msgIdx) => {
						if (isProtectedMessageId(msg)) return true;
						if (scope.minAppliedAt === undefined || msgIdx < modelStart) return false;
						const mappedTranscriptIdx = tailStart + (msgIdx - modelStart);
						return mappedTranscriptIdx >= scope.minAppliedAt;
					},
					stripNode,
				);
			} else {
				walked = stripNode(val);
			}

			if (walked !== val && copy === undefined) {
				copy = {};
				for (let prev = 0; prev < index; prev += 1) {
					const prevKey = keys[prev]!;
					copy[prevKey] = session[prevKey];
				}
			}
			if (copy !== undefined) copy[key] = walked;
		}
		return copy ?? session;
	};

	let stateCopy: Record<string, unknown> | undefined;
	const topKeys = Object.keys(state);
	for (let index = 0; index < topKeys.length; index += 1) {
		const key = topKeys[index]!;
		const val = state[key];
		let walked: unknown = val;

		if (key === "sessions" && Array.isArray(val)) {
			walked = stripArrayWithPredicate(
				val,
				() => false,
				(entry) => {
					if (
						!Array.isArray(entry) ||
						entry.length < 2 ||
						typeof entry[0] !== "string" ||
						!isPlainJsonObject(entry[1])
					) {
						return stripNode(entry);
					}
					const nextSession = stripSession(entry[1]);
					if (nextSession === entry[1] && entry.length === 2) return entry;
					if (entry.length === 2) return [entry[0], nextSession];
					const rest = stripArrayWithPredicate(entry.slice(2), () => false, stripNode);
					return nextSession === entry[1] && rest === entry.slice(2)
						? entry
						: [entry[0], nextSession, ...rest];
				},
			);
		} else {
			walked = stripNode(val);
		}

		if (walked !== val && stateCopy === undefined) {
			stateCopy = {};
			for (let prev = 0; prev < index; prev += 1) {
				const prevKey = topKeys[prev]!;
				stateCopy[prevKey] = state[prevKey];
			}
		}
		if (stateCopy !== undefined) stateCopy[key] = walked;
	}

	return {
		changed: replacedCount > 0,
		replacedCount,
		savedBytes,
		value: stateCopy ?? state,
	};
}
