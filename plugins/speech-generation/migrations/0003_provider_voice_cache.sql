CREATE TABLE IF NOT EXISTS plugin_speech_generation_provider_voice_cache (
	backend_id TEXT NOT NULL,
	clip_sha256 TEXT NOT NULL,
	remote_voice_id TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (backend_id, clip_sha256)
);
