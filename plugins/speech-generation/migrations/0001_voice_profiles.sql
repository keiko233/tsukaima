CREATE TABLE IF NOT EXISTS plugin_speech_generation_voice_profiles (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	preferred_driver TEXT,
	preferred_backend_id TEXT,
	primary_ref_json TEXT,
	emotion_refs_json TEXT NOT NULL DEFAULT '{}',
	provider_bindings_json TEXT NOT NULL DEFAULT '{}',
	default_speed REAL NOT NULL DEFAULT 1.0,
	tags_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
