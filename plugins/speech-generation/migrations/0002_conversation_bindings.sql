CREATE TABLE IF NOT EXISTS plugin_speech_generation_conversation_bindings (
	conversation_id TEXT PRIMARY KEY,
	voice_profile_id TEXT NOT NULL,
	auto_reply_mode TEXT,
	updated_at TEXT NOT NULL
);
