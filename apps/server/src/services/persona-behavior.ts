import {
	personaVoiceBindingSchema,
	type PersonaSummary,
	type PersonaVoiceBinding,
} from "@tsukaima/contracts";
import type { personas } from "@tsukaima/db";

type PersonaRow = typeof personas.$inferSelect;

/**
 * Persona behavior settings stored in `personas.behavior_json`. Imported DSH personas carry
 * `complete` (the persona is a complete system prompt, so the shared chat base prompt is
 * omitted) and `includeRuntimeContext` (`false` drops runtime facts such as the clock from the
 * turn context). `voice` binds an optional `VoiceProfile` and auto-voice policy for speech synthesis.
 */
export interface PersonaBehavior {
	readonly complete: boolean;
	readonly includeRuntimeContext: boolean;
	readonly voice?: PersonaVoiceBinding | undefined;
}

export const DEFAULT_PERSONA_BEHAVIOR: PersonaBehavior = {
	complete: false,
	includeRuntimeContext: true,
};

export function parsePersonaAliases(value: string | null): string[] {
	if (value === null) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
			: [];
	} catch {
		return [];
	}
}

function parseBehaviorRecord(json: string | null | undefined): Record<string, unknown> {
	if (json === null || json === undefined || json.trim().length === 0) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(json);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return {};
		}
		return { ...(parsed as Record<string, unknown>) };
	} catch {
		return {};
	}
}

export function parsePersonaBehavior(json: string | null | undefined): PersonaBehavior {
	const record = parseBehaviorRecord(json);
	const parsedVoice =
		record.voice === undefined || record.voice === null
			? undefined
			: personaVoiceBindingSchema.safeParse(record.voice);
	const voice = parsedVoice?.success === true ? parsedVoice.data : undefined;
	return {
		complete:
			typeof record.complete === "boolean" ? record.complete : DEFAULT_PERSONA_BEHAVIOR.complete,
		includeRuntimeContext:
			typeof record.includeRuntimeContext === "boolean"
				? record.includeRuntimeContext
				: DEFAULT_PERSONA_BEHAVIOR.includeRuntimeContext,
		...(voice === undefined ? {} : { voice }),
	};
}

/**
 * Update `voice` inside an existing `personas.behavior_json` payload while preserving `complete`,
 * `includeRuntimeContext`, and any forward-compatible keys. Passing `null` clears `voice`; passing
 * `undefined` keeps the existing `voice` untouched.
 */
export function mergePersonaBehaviorVoice(
	existingJson: string | null | undefined,
	voice: PersonaVoiceBinding | null | undefined,
): string {
	const record = parseBehaviorRecord(existingJson);
	if (voice === undefined) {
		return JSON.stringify(record);
	}
	if (voice === null) {
		delete record.voice;
		return JSON.stringify(record);
	}
	record.voice = personaVoiceBindingSchema.parse(voice);
	return JSON.stringify(record);
}

export function toPersonaSummary(row: PersonaRow): PersonaSummary {
	let prompt = "";
	try {
		const parsed: unknown = JSON.parse(row.promptJson);
		prompt = typeof parsed === "string" ? parsed : row.promptJson;
	} catch {
		prompt = row.promptJson;
	}
	const behavior = parsePersonaBehavior(row.behaviorJson);
	return {
		createdAt: row.createdAt,
		id: row.id,
		isActive: row.isActive === 1,
		name: row.name,
		prompt,
		selfAliases: parsePersonaAliases(row.aliasesJson),
		summary: row.summary,
		...(behavior.voice === undefined ? {} : { voice: behavior.voice }),
	};
}
