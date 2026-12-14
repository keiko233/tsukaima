import { randomUUID } from "node:crypto";
import {
	conversationVoiceBindingSchema,
	personaAutoVoiceModeSchema,
	speechDriverKindSchema,
	voiceProfileSchema,
	voiceProfileUpsertInputSchema,
	voiceProviderBindingsSchema,
	voiceReferenceClipSchema,
	type ConversationVoiceBinding,
	type PersonaAutoVoiceMode,
	type VoiceProfile,
	type VoiceProfileUpsertInput,
	type VoiceReferenceClip,
} from "@tsukaima/contracts";
import type { PluginDatabaseApi, PluginStorage } from "@tsukaima/sdk";

interface ProfileRow {
	readonly created_at: string;
	readonly default_speed: number;
	readonly description: string;
	readonly emotion_refs_json: string;
	readonly id: string;
	readonly name: string;
	readonly preferred_backend_id: string | null;
	readonly preferred_driver: string | null;
	readonly primary_ref_json: string | null;
	readonly provider_bindings_json: string;
	readonly tags_json: string;
	readonly updated_at: string;
}

interface ConversationBindingRow {
	readonly auto_reply_mode: string | null;
	readonly conversation_id: string;
	readonly updated_at: string;
	readonly voice_profile_id: string;
}

interface VoiceCacheRow {
	readonly remote_voice_id: string;
}

const PROFILES_STORAGE_KEY = "voice_profiles_v1";
const BINDINGS_STORAGE_KEY = "conversation_bindings_v1";
const CACHE_STORAGE_KEY = "provider_voice_cache_v1";

function slugifyProfileId(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 48);
	return slug.length > 0 ? slug : `voice-${randomUUID().slice(0, 8)}`;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
	if (raw === null || raw === undefined || raw.trim().length === 0) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToVoiceProfile(row: ProfileRow): VoiceProfile {
	const rawPrimary = parseJsonSafe<unknown>(row.primary_ref_json, undefined);
	const primaryParsed =
		rawPrimary === undefined ? undefined : voiceReferenceClipSchema.safeParse(rawPrimary);
	const rawEmotions = parseJsonSafe<Record<string, unknown>>(row.emotion_refs_json, {});
	const emotionRefs: Record<string, VoiceReferenceClip> = {};
	for (const [emotion, clip] of Object.entries(rawEmotions)) {
		const parsed = voiceReferenceClipSchema.safeParse(clip);
		if (parsed.success) emotionRefs[emotion] = parsed.data;
	}
	const bindingsParsed = voiceProviderBindingsSchema.safeParse(
		parseJsonSafe<unknown>(row.provider_bindings_json, {}),
	);
	const driverParsed =
		row.preferred_driver === null
			? undefined
			: speechDriverKindSchema.safeParse(row.preferred_driver);
	const rawTags = parseJsonSafe<unknown>(row.tags_json, []);
	const tags = Array.isArray(rawTags)
		? rawTags.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
		: [];
	return voiceProfileSchema.parse({
		createdAt: row.created_at,
		defaultSpeed: Number.isFinite(row.default_speed) ? row.default_speed : 1,
		description: row.description,
		emotionRefs,
		id: row.id,
		name: row.name,
		...(row.preferred_backend_id ? { preferredBackendId: row.preferred_backend_id } : {}),
		...(driverParsed?.success ? { preferredDriver: driverParsed.data } : {}),
		...(primaryParsed?.success ? { primaryRef: primaryParsed.data } : {}),
		providerBindings: bindingsParsed.success ? bindingsParsed.data : {},
		tags,
		updatedAt: row.updated_at,
	});
}

export class VoiceProfileStore {
	readonly #database: PluginDatabaseApi | undefined;
	readonly #storage: PluginStorage | undefined;

	constructor(options: {
		readonly database?: PluginDatabaseApi | undefined;
		readonly storage?: PluginStorage | undefined;
	}) {
		this.#database = options.database;
		this.#storage = options.storage;
	}

	async listProfiles(): Promise<readonly VoiceProfile[]> {
		if (this.#database !== undefined) {
			const rows = await this.#database.query<ProfileRow>(
				`SELECT id, name, description, preferred_driver, preferred_backend_id, primary_ref_json,
					emotion_refs_json, provider_bindings_json, default_speed, tags_json, created_at, updated_at
				 FROM plugin_speech_generation_voice_profiles
				 ORDER BY updated_at DESC, id ASC`,
			);
			return rows.map(rowToVoiceProfile);
		}
		const raw = await this.#storage?.global.get<unknown[]>(PROFILES_STORAGE_KEY);
		if (!Array.isArray(raw)) return [];
		return raw.flatMap((item) => {
			const parsed = voiceProfileSchema.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		});
	}

	async getProfile(id: string): Promise<VoiceProfile | undefined> {
		const trimmed = id.trim();
		if (trimmed.length === 0) return undefined;
		if (this.#database !== undefined) {
			const rows = await this.#database.query<ProfileRow>(
				`SELECT id, name, description, preferred_driver, preferred_backend_id, primary_ref_json,
					emotion_refs_json, provider_bindings_json, default_speed, tags_json, created_at, updated_at
				 FROM plugin_speech_generation_voice_profiles
				 WHERE id = ?1
				 LIMIT 1`,
				[trimmed],
			);
			return rows[0] === undefined ? undefined : rowToVoiceProfile(rows[0]);
		}
		const all = await this.listProfiles();
		return all.find((profile) => profile.id === trimmed);
	}

	async upsertProfile(rawInput: VoiceProfileUpsertInput): Promise<VoiceProfile> {
		const input = voiceProfileUpsertInputSchema.parse(rawInput);
		const now = new Date().toISOString();
		const id = input.id && input.id.length > 0 ? input.id : slugifyProfileId(input.name);
		const existing = await this.getProfile(id);

		const primaryRef =
			input.primaryRef === null ? undefined : (input.primaryRef ?? existing?.primaryRef);
		const preferredDriver =
			input.preferredDriver === null
				? undefined
				: (input.preferredDriver ?? existing?.preferredDriver);
		const preferredBackendId =
			input.preferredBackendId === null
				? undefined
				: (input.preferredBackendId ?? existing?.preferredBackendId);

		const next: VoiceProfile = voiceProfileSchema.parse({
			createdAt: existing?.createdAt ?? now,
			defaultSpeed: input.defaultSpeed ?? existing?.defaultSpeed ?? 1,
			description: input.description ?? existing?.description ?? "",
			emotionRefs: input.emotionRefs ?? existing?.emotionRefs ?? {},
			id,
			name: input.name,
			...(preferredBackendId === undefined ? {} : { preferredBackendId }),
			...(preferredDriver === undefined ? {} : { preferredDriver }),
			...(primaryRef === undefined ? {} : { primaryRef }),
			providerBindings: input.providerBindings ?? existing?.providerBindings ?? {},
			tags: input.tags ?? existing?.tags ?? [],
			updatedAt: now,
		});

		if (this.#database !== undefined) {
			await this.#database.query(
				`INSERT INTO plugin_speech_generation_voice_profiles (
					id, name, description, preferred_driver, preferred_backend_id, primary_ref_json,
					emotion_refs_json, provider_bindings_json, default_speed, tags_json, created_at, updated_at
				) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
				ON CONFLICT(id) DO UPDATE SET
					name = excluded.name,
					description = excluded.description,
					preferred_driver = excluded.preferred_driver,
					preferred_backend_id = excluded.preferred_backend_id,
					primary_ref_json = excluded.primary_ref_json,
					emotion_refs_json = excluded.emotion_refs_json,
					provider_bindings_json = excluded.provider_bindings_json,
					default_speed = excluded.default_speed,
					tags_json = excluded.tags_json,
					updated_at = excluded.updated_at`,
				[
					next.id,
					next.name,
					next.description,
					next.preferredDriver ?? null,
					next.preferredBackendId ?? null,
					next.primaryRef === undefined ? null : JSON.stringify(next.primaryRef),
					JSON.stringify(next.emotionRefs),
					JSON.stringify(next.providerBindings),
					next.defaultSpeed,
					JSON.stringify(next.tags),
					next.createdAt,
					next.updatedAt,
				],
			);
			return next;
		}

		const current = [...(await this.listProfiles())].filter((item) => item.id !== next.id);
		current.unshift(next);
		await this.#storage?.global.set(PROFILES_STORAGE_KEY, current);
		return next;
	}

	async deleteProfile(id: string): Promise<boolean> {
		const trimmed = id.trim();
		if (trimmed.length === 0) return false;
		const existing = await this.getProfile(trimmed);
		if (existing === undefined) return false;
		if (this.#database !== undefined) {
			await this.#database.query(
				`DELETE FROM plugin_speech_generation_voice_profiles WHERE id = ?1`,
				[trimmed],
			);
			await this.#database.query(
				`DELETE FROM plugin_speech_generation_conversation_bindings WHERE voice_profile_id = ?1`,
				[trimmed],
			);
			return true;
		}
		const remaining = (await this.listProfiles()).filter((item) => item.id !== trimmed);
		await this.#storage?.global.set(PROFILES_STORAGE_KEY, remaining);
		return true;
	}

	async listConversationBindings(): Promise<readonly ConversationVoiceBinding[]> {
		if (this.#database !== undefined) {
			const rows = await this.#database.query<ConversationBindingRow>(
				`SELECT conversation_id, voice_profile_id, auto_reply_mode, updated_at
				 FROM plugin_speech_generation_conversation_bindings
				 ORDER BY updated_at DESC`,
			);
			return rows.map((row) => {
				const modeParsed =
					row.auto_reply_mode === null
						? undefined
						: personaAutoVoiceModeSchema.safeParse(row.auto_reply_mode);
				return conversationVoiceBindingSchema.parse({
					...(modeParsed?.success ? { autoReplyMode: modeParsed.data } : {}),
					conversationId: row.conversation_id,
					updatedAt: row.updated_at,
					voiceProfileId: row.voice_profile_id,
				});
			});
		}
		const raw = await this.#storage?.global.get<unknown[]>(BINDINGS_STORAGE_KEY);
		if (!Array.isArray(raw)) return [];
		return raw.flatMap((entry) => {
			const parsed = conversationVoiceBindingSchema.safeParse(entry);
			return parsed.success ? [parsed.data] : [];
		});
	}

	async getConversationBinding(
		conversationId: string,
	): Promise<ConversationVoiceBinding | undefined> {
		const trimmed = conversationId.trim();
		if (trimmed.length === 0) return undefined;
		if (this.#database !== undefined) {
			const rows = await this.#database.query<ConversationBindingRow>(
				`SELECT conversation_id, voice_profile_id, auto_reply_mode, updated_at
				 FROM plugin_speech_generation_conversation_bindings
				 WHERE conversation_id = ?1
				 LIMIT 1`,
				[trimmed],
			);
			const row = rows[0];
			if (row === undefined) return undefined;
			const modeParsed =
				row.auto_reply_mode === null
					? undefined
					: personaAutoVoiceModeSchema.safeParse(row.auto_reply_mode);
			return conversationVoiceBindingSchema.parse({
				...(modeParsed?.success ? { autoReplyMode: modeParsed.data } : {}),
				conversationId: row.conversation_id,
				updatedAt: row.updated_at,
				voiceProfileId: row.voice_profile_id,
			});
		}
		const all = await this.listConversationBindings();
		return all.find((item) => item.conversationId === trimmed);
	}

	async setConversationBinding(input: {
		readonly autoReplyMode?: PersonaAutoVoiceMode | undefined;
		readonly conversationId: string;
		readonly voiceProfileId: string | null;
	}): Promise<ConversationVoiceBinding | null> {
		const conversationId = input.conversationId.trim();
		if (conversationId.length === 0) throw new Error("conversationId is required");
		if (input.voiceProfileId === null || input.voiceProfileId.trim().length === 0) {
			if (this.#database !== undefined) {
				await this.#database.query(
					`DELETE FROM plugin_speech_generation_conversation_bindings WHERE conversation_id = ?1`,
					[conversationId],
				);
			} else {
				const remaining = (await this.listConversationBindings()).filter(
					(item) => item.conversationId !== conversationId,
				);
				await this.#storage?.global.set(BINDINGS_STORAGE_KEY, remaining);
			}
			return null;
		}
		const next = conversationVoiceBindingSchema.parse({
			...(input.autoReplyMode === undefined ? {} : { autoReplyMode: input.autoReplyMode }),
			conversationId,
			updatedAt: new Date().toISOString(),
			voiceProfileId: input.voiceProfileId.trim(),
		});
		if (this.#database !== undefined) {
			await this.#database.query(
				`INSERT INTO plugin_speech_generation_conversation_bindings (
					conversation_id, voice_profile_id, auto_reply_mode, updated_at
				) VALUES (?1, ?2, ?3, ?4)
				ON CONFLICT(conversation_id) DO UPDATE SET
					voice_profile_id = excluded.voice_profile_id,
					auto_reply_mode = excluded.auto_reply_mode,
					updated_at = excluded.updated_at`,
				[next.conversationId, next.voiceProfileId, next.autoReplyMode ?? null, next.updatedAt],
			);
			return next;
		}
		const current = [...(await this.listConversationBindings())].filter(
			(item) => item.conversationId !== conversationId,
		);
		current.unshift(next);
		await this.#storage?.global.set(BINDINGS_STORAGE_KEY, current);
		return next;
	}

	async getCachedRemoteVoiceId(backendId: string, clipSha256: string): Promise<string | undefined> {
		if (this.#database !== undefined) {
			const rows = await this.#database.query<VoiceCacheRow>(
				`SELECT remote_voice_id
				 FROM plugin_speech_generation_provider_voice_cache
				 WHERE backend_id = ?1 AND clip_sha256 = ?2
				 LIMIT 1`,
				[backendId, clipSha256],
			);
			return rows[0]?.remote_voice_id;
		}
		const map = (await this.#storage?.global.get<Record<string, string>>(CACHE_STORAGE_KEY)) ?? {};
		return map[`${backendId}:${clipSha256}`];
	}

	async setCachedRemoteVoiceId(
		backendId: string,
		clipSha256: string,
		remoteVoiceId: string,
	): Promise<void> {
		const now = new Date().toISOString();
		if (this.#database !== undefined) {
			await this.#database.query(
				`INSERT INTO plugin_speech_generation_provider_voice_cache (
					backend_id, clip_sha256, remote_voice_id, created_at
				) VALUES (?1, ?2, ?3, ?4)
				ON CONFLICT(backend_id, clip_sha256) DO UPDATE SET
					remote_voice_id = excluded.remote_voice_id,
					created_at = excluded.created_at`,
				[backendId, clipSha256, remoteVoiceId, now],
			);
			return;
		}
		const prev = await this.#storage?.global.get<Record<string, string>>(CACHE_STORAGE_KEY);
		const map: Record<string, string> = { ...prev };
		map[`${backendId}:${clipSha256}`] = remoteVoiceId;
		await this.#storage?.global.set(CACHE_STORAGE_KEY, map);
	}
}
