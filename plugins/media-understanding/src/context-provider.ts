import type { MessagePart } from "@tsukaima/contracts";
import type { PluginContext } from "@tsukaima/sdk";
import {
	MEDIA_MODALITIES,
	modalityActive,
	type MediaModality,
	type MediaUnderstandingConfig,
} from "./config.ts";
import { MEDIA_UNDERSTANDING_MODEL_NAME } from "./manifest.ts";

/** Characters one hint may spend; it must never crowd out the turn's own context. */
export const MEDIA_HINT_MAX_CHARS = 1_200;

/** Inputs the active model advertises, from the host model catalog. */
export type ModelInputReader = (modelRef: {
	readonly modelId: string;
	readonly providerId: string;
}) => readonly string[] | undefined;

function modalityOf(part: MessagePart): MediaModality | undefined {
	if (part.type === "video") return "video";
	if (part.type === "audio") return "audio";
	if (part.type === "image" || part.type === "sticker") return "image";
	return undefined;
}

/**
 * Media ids the turn's own inputs carry, grouped by modality. Only parts whose bytes are in the
 * media store qualify: an unresolvable reference would only invite a failing tool call.
 */
export function collectMediaReferences(
	parts: readonly MessagePart[],
): Readonly<Record<MediaModality, readonly string[]>> {
	const found: Record<MediaModality, string[]> = { audio: [], image: [], video: [] };
	for (const part of parts) {
		const modality = modalityOf(part);
		if (
			modality === undefined ||
			part.type === "text" ||
			part.type === "mention" ||
			part.type === "channel-native"
		) {
			continue;
		}
		if (
			part.type === "audio" &&
			part.transcript !== undefined &&
			part.transcript.trim().length > 0
		) {
			continue;
		}
		if (part.mediaId === undefined) continue;
		if (!found[modality].includes(part.mediaId)) found[modality].push(part.mediaId);
	}
	return found;
}

/**
 * Short turn-context hint naming the `understand_media` references for modalities the running
 * model cannot read. Returns `undefined` when every referenced modality is already readable, so
 * a capable model never gets told about a tool it does not need.
 */
export function renderMediaUnderstandingHint(input: {
	readonly config: MediaUnderstandingConfig;
	readonly modelInputs: readonly string[] | undefined;
	readonly parts: readonly MessagePart[];
}): string | undefined {
	const references = collectMediaReferences(input.parts);
	const lines: string[] = [];
	for (const modality of MEDIA_MODALITIES) {
		const ids = references[modality];
		if (ids.length === 0) continue;
		// An unknown model catalog entry must not be read as "text only": claiming a model cannot
		// read a modality it actually supports would push it toward a needless tool call.
		if (
			input.modelInputs === undefined &&
			input.config.modalities[modality].activation !== "always"
		) {
			continue;
		}
		const supported = input.modelInputs?.includes(modality) === true;
		if (!modalityActive(input.config, modality, supported)) continue;
		lines.push(
			`- ${modality} (${ids.map((id) => `mediaId=${id}`).join(", ")}): this model cannot read ${modality} directly.`,
		);
	}
	if (lines.length === 0) return undefined;
	const hint = [
		`Unreadable inbound media is attached to this turn. To answer anything about it, load and call \`${MEDIA_UNDERSTANDING_MODEL_NAME}\` with the mediaId; it delegates the analysis to a model that can read that modality.`,
		...lines,
		"Never guess what the media contains.",
	].join("\n");
	return hint.length <= MEDIA_HINT_MAX_CHARS ? hint : hint.slice(0, MEDIA_HINT_MAX_CHARS);
}

/**
 * Host seam for the ephemeral turn context. The server resolves the running model and the turn's
 * parts, then calls this; a failure degrades to no hint rather than a broken turn.
 */
export function createMediaUnderstandingTurnContext(
	context: PluginContext,
	getConfig: () => MediaUnderstandingConfig,
): (input: {
	readonly modelInputs: readonly string[] | undefined;
	readonly parts: readonly MessagePart[];
}) => Promise<string | undefined> {
	return async (input) => {
		try {
			return renderMediaUnderstandingHint({
				config: getConfig(),
				modelInputs: input.modelInputs,
				parts: input.parts,
			});
		} catch (error) {
			context.logger.debug("media understanding hint unavailable", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	};
}
