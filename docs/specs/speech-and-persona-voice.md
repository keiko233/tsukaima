# Speech synthesis, inbound STT, and Persona voice binding

Status: Phase 1 and Phase 2 implemented
Owner: `@tsukaima/contracts`, `@tsukaima/sdk`, `@tsukaima/server`, `@tsukaima-plugin/onebot-napcat`, `@tsukaima-plugin/speech-generation`, `@tsukaima/web`

## 1. Purpose and current boundary

Tsukaima already carries canonical `"audio"` `MessagePart` payloads across `@tsukaima/contracts`,
content-addressed `MediaService` storage (`kind: "audio"`), OneBot/NapCat outbound `record` segment
splitting (`splitOutboundPartBatches` + `base64://` resolution), and `MODEL_CAPABILITIES.audioTranscribe`
(`"audio.transcribe"`) / `MODEL_CAPABILITIES.audioTts` (`"audio.tts"`).

Prior to this specification, four structural gaps prevented reliable end-to-end voice interaction and
character-faithful Persona voice synthesis:

1. **Inbound OneBot voice byte retrieval and policy routing**:
   - `OneBotChannel.fetchMedia` handled `image`/`sticker` (`get_image`) and `file`/`video`
     (`get_file`), returning `undefined` for `part.type === "audio"`. Because QQ PTT segments arrive
     as SILK v3 `record` references without an inline HTTP byte payload, `ONEBOT_AUDIO_TRANSCRIBE_BINDING`
     received `audio === undefined` and silently skipped transcription.
   - `ONEBOT_AUDIO_TRANSCRIBE_BINDING` scanned `pluginHost.modelProviders()` in registration order
     without consulting `modelPolicies` for `"audio.transcribe"` or recording `"audio"` usage in
     `ModelUsageLedger`.
   - `AiProviderRegistry.transcribeAudio` uploaded multipart audio under the extensionless filename
     `"audio"`, which strict OpenAI-compatible STT servers (Whisper, Groq, SiliconFlow,
     `faster-whisper-server`) reject when inferring container format from the filename suffix.
2. **No host/SDK speech synthesis capability port**:
   - `"audio.tts"` existed in `MODEL_CAPABILITIES` and `AiProviderModel.supportsTts`, yet
     `MODEL_ROUTING_ROLES` omitted `"audio.tts"`, `PluginModelProvider` / `PluginModelRegistry` had
     no `synthesizeSpeech` port, and `AiProviderRegistry` did not expose `POST /audio/speech`.
3. **No Persona-scoped voice identity or zero-shot reference audio model**:
   - Modern anime/character TTS engines (**IndexTTS-2 / 2.5**, **GPT-SoVITS `api_v2`**, **Fish Audio
     `s3-pro`**, and **SiliconFlow CosyVoice2 / IndexTTS-2**) are zero-shot reference-audio systems
     rather than static string `voice: "alloy"` presets. A single Tsukaima Persona requires one
     reusable `VoiceProfile` backed by content-addressed `MediaService` reference clips (`primaryRef`
     plus per-emotion `emotionRefs`) and engine-specific `providerBindings`.
4. **No deterministic speech script sanitization or multi-driver emotion compilation**:
   - Chat replies contain Markdown formatting, fenced code blocks, URLs, and roleplay action markers
     (`*sighs*`, `（轻声）`) that produce severe pronunciation artifacts if sent raw to TTS, while
     inline emotion tags (`[laughing]`, `[sigh]`) are only valid on engines that explicitly parse
     them (such as Fish Audio `s3-pro`).

This spec defines **Phase 1** (asynchronous voice message listening, `VoiceProfile` & Persona voice
cascade, four local/cloud TTS backend drivers, deterministic script sanitization, `generate_speech`
tool + optional auto-voice replies, and WebUI audio playback/management) and reserves the **Phase 2**
`context.ingress` full-duplex real-time voice session protocol.

## 2. Architecture overview

```text
Inbound Voice (QQ record / WebUI audio)
  │
  ├──► OneBotChannel.fetchMedia(type="audio")
  │      └─ get_record(out_format="mp3") ─► get_record(out_format="wav") ─► get_file
  ├──► InboundMediaResolver ─► MediaService (kind="audio", mediaId, sha256)
  └──► ONEBOT_AUDIO_TRANSCRIBE_BINDING
         └─ Policy route ("audio.transcribe": primary ─► fallbacks ─► catalog)
         └─ Extension-aware multipart /audio/transcriptions + ModelUsageLedger(kind="audio")

Outbound Voice (@tsukaima-plugin/speech-generation)
  │
  ├──► 4-Tier Voice Cascade:
  │      1. Tool explicit override (voiceProfileId / providerId / voice)
  │      2. Conversation voice binding (plugin SQLite conversation_voice_bindings)
  │      3. Active Persona voice binding (personas.behavior_json.voice via host port)
  │      4. Plugin defaultVoiceProfileId / routed "audio.tts" model policy
  │
  ├──► Deterministic Script Pipeline (prepareSpeechScript):
  │      Strip fenced code / URLs / Markdown / RP stage directions ─► Skip code-heavy or empty
  │      ─► Resolve emotion & compile inline tags only when driver.supportsInlineTags === true
  │
  ├──► Multi-Backend Driver Dispatch:
  │      ├─ model-registry / openai-compatible (/v1/audio/speech + SiliconFlow references[])
  │      ├─ indextts (IndexTTS-2 / 2.5 decoupled spk_audio_prompt + emo_audio_prompt / emo_vector / emo_text)
  │      ├─ gpt-sovits (api_v2 POST /tts + serialized weight switch mutex + signed ref URL)
  │      └─ fish-audio (POST /v1/tts + model: s3-pro + sha256->reference_id cache + [tags])
  │
  └──► MediaService.store(kind="audio", source="generated")
         └─ Deliver via context.outbound.sendToConversation OR return tsukaima://media/<mediaId>
```

## 3. Host contracts and SDK surfaces

### 3.1 Model routing and capability contracts (`@tsukaima/contracts`)

- `MODEL_ROUTING_ROLES` includes `"audio.tts"` immediately after `"audio.transcribe"`.
- WebUI Model Routing (`ROLE_GROUPS`) exposes `"audio.tts"` (`settings_models_role_audio_tts`,
  `Text to speech` / `语音合成`) so operators can configure primary and fallback TTS models across
  any OpenAI-compatible or plugin-registered provider.
- `packages/contracts/src/speech.ts` defines shared schemas for:
  - `speechEmotionSchema` / `SPEECH_EMOTIONS`: canonical emotion keys (`neutral`, `happy`, `angry`,
    `sad`, `afraid`, `disgusted`, `melancholic`, `surprised`, `calm`, `whisper`, `excited`).
  - `voiceReferenceClipSchema`: `{ mediaId, sha256?, mimeType?, promptText, language, durationMs? }`.
  - `voiceProviderBindingsSchema`: per-engine binding overrides (`openai`, `indextts`, `gptSovits`,
    `fishAudio`).
  - `voiceProfileSchema` and `voiceProfileUpsertInputSchema`.
  - `personaVoiceBindingSchema`: `{ voiceProfileId?: string | null, autoReplyMode?: "inherit" | "off" | "mirror-audio" | "always", speed?: number, defaultEmotion?: string }`, attached as optional `voice` on `personaSummarySchema` and `personaUpsertInputSchema`.

### 3.2 Plugin SDK speech synthesis port (`@tsukaima/sdk`)

`packages/sdk/src/speech.ts` introduces:

- `PluginSpeechReferenceAudio`: `{ audio: Uint8Array, mimeType: string, promptText?: string, language?: string, sha256?: string }`.
- `PluginSpeechSynthesizeRequest`: `{ text, providerId?, modelId?, voice?, format?, speed?, emotion?, instructions?, language?, referenceAudios?, emotionReferenceAudio?, signal? }`.
- `PluginSpeechSynthesizeResult`: `{ audio: Uint8Array, mimeType: string, providerId: string, modelId: string, durationMs?, sampleRate? }`.
- `PluginSpeechSynthesizePort`: `{ synthesizeSpeech(request): Promise<PluginSpeechSynthesizeResult> | PluginSpeechSynthesizeResult }`.
- `PluginModelProvider.synthesizeSpeech` / `PluginModelProvider.speechSynthesize` and
  `PluginModelRegistry.synthesizeSpeech`.
- `PERSONA_VOICE_RESOLVER_BINDING` (`"speech-generation.personaVoiceResolver"`) &
  `PluginPersonaVoiceResolverPort`: narrow read-only host dependency binding allowing
  `speech-generation` to query the active Persona (`personaId`, `personaName`, `voice`) for a
  `conversationId` without importing server internals.

### 3.3 Built-in AI provider audio module (`apps/server/src/services/ai-provider-audio.ts`)

To keep `apps/server/src/services/ai-provider-registry.ts` below its file-budget ceiling, audio HTTP
protocol logic lives in `ai-provider-audio.ts`:

- **Extension-aware STT (`transcribeOpenAiAudio`)**: maps `mimeType` (or magic bytes) to a concrete
  extension (`.mp3`, `.wav`, `.ogg`, `.opus`, `.webm`, `.m4a`, `.flac`) on the multipart `file`
  field (`audio.<ext>`), preventing format-detection failures on strict Whisper/SiliconFlow endpoints.
- **OpenAI & SiliconFlow TTS (`synthesizeOpenAiSpeech`)**: calls `POST ${baseUrl}/audio/speech` for
  `openai` and `openai-compatible` profiles when a model advertises `MODEL_CAPABILITIES.audioTts`.
  Supports `voice`, `response_format`, `speed`, `instructions` (for `gpt-4o-mini-tts`), and optional
  SiliconFlow zero-shot `references: [{ audio: "data:<mime>;base64,...", text }]` when
  `referenceAudios` are supplied.
- **Media usage ledger**: `MEDIA_USAGE_RECORDER_BINDING` classifies `audio.*` capabilities under
  `ModelUsageKind = "audio"`.

## 4. Inbound OneBot voice hardening

1. **`OneBotChannel.fetchMedia` for `part.type === "audio"`**:
   - Calls OneBot `get_record` with `{ file: reference, out_format: "mp3" }` (or `file_id` when
     `channelRef` is present and NapCat rejects `file`).
   - If `get_record` with `"mp3"` fails or yields no inline bytes, falls back to
     `get_record({ ..., out_format: "wav" })`, and finally `get_file`.
   - Extracted into `plugins/onebot-napcat/src/protocol/inbound-media.ts` so
     `plugins/onebot-napcat/src/protocol/channel.ts` shrinks below its ratchet ceiling.
2. **Policy-routed `ONEBOT_AUDIO_TRANSCRIBE_BINDING`**:
   - If `audioInput.audio` is absent, fetches bytes through the active OneBot channel's
     `fetchMedia({ type: "audio", channelRef, sourceUrl, mimeType, durationMs })` with guarded
     `media.storeFromUrl` fallback for `http(s)://` URLs.
   - Orders candidate `(provider, modelId)` pairs using `routingPolicies()` for
     `MODEL_CAPABILITIES.audioTranscribe` (`primary` -> `fallbacks`), followed by remaining
     configured STT-capable providers.
   - Records successful calls to `modelUsageLedger.recordUsage({ capability: "audio.transcribe", kind: "audio", count: 1, ... })`.

## 5. Persona voice binding and `VoiceProfile` data model

### 5.1 Persistence boundaries

- **Core database (`personas.behavior_json`)**: stores optional `voice: PersonaVoiceBinding` inside
  `personas.behavior_json` alongside `complete` and `includeRuntimeContext` (parsed via
  `apps/server/src/services/persona-behavior.ts`). No destructive SQL migration on `personas` is
  required, and existing DSH/Tsukaima databases remain 100% compatible.
- **Plugin SQLite database (`plugins/speech-generation/migrations/0001_init.sql`)**:
  - `voice_profiles`: `id TEXT PRIMARY KEY`, `name TEXT NOT NULL`, `description TEXT NOT NULL`,
    `preferred_driver TEXT`, `primary_ref_json TEXT`, `emotion_refs_json TEXT NOT NULL`,
    `provider_bindings_json TEXT NOT NULL`, `default_speed REAL NOT NULL DEFAULT 1.0`,
    `tags_json TEXT NOT NULL DEFAULT '[]'`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`.
  - `conversation_voice_bindings`: `conversation_id TEXT PRIMARY KEY`,
    `voice_profile_id TEXT NOT NULL`, `auto_reply_mode TEXT`, `updated_at TEXT NOT NULL`.
  - `provider_voice_cache`: `(backend_id, clip_sha256) PRIMARY KEY`, `remote_voice_id TEXT NOT NULL`,
    `created_at TEXT NOT NULL` — caches uploaded zero-shot reference IDs (e.g., Fish Audio or
    SiliconFlow voice URIs) keyed by `MediaService` `sha256` so identical clips are never re-uploaded.

### 5.2 4-tier voice resolution cascade

When `generate_speech` or the outbound auto-voice synthesizer runs for `conversationId`:

1. **Explicit tool parameters**: `voiceProfileId` (or explicit `backendId` / `providerId` + `voice`)
   passed directly to `generate_speech`.
2. **Conversation voice binding**: row in `conversation_voice_bindings` for `conversationId`.
3. **Active Persona voice binding**: resolved via `PERSONA_VOICE_RESOLVER_BINDING` across Tsukaima's
   existing `conversation -> chat-object -> chat-kind -> global` active `persona_bindings` hierarchy.
4. **Plugin default / model routing policy**: `defaultVoiceProfileId` from `speech-generation`
   settings, falling back to the host's `"audio.tts"` routing policy (`MEDIA_ROUTING_POLICIES_BINDING`).

## 6. Multi-backend TTS drivers

`@tsukaima-plugin/speech-generation` implements a common `SpeechBackendDriver` interface across four
driver families:

### 6.1 OpenAI-compatible & SiliconFlow (`drivers/openai-speech.ts`)

- Supports both host-registered `"audio.tts"` providers (`driver: "model-registry"`, delegating to
  `context.models.synthesizeSpeech`) and standalone OpenAI-compatible endpoints
  (`driver: "openai-compatible"`, e.g. Kokoro-FastAPI, vLLM-Omni, LocalAI, SiliconFlow).
- **Standard dialect**: `POST /v1/audio/speech` with `{ model, input, voice, response_format, speed }`
  plus optional `instructions` when emotion/style guidance is supported (`gpt-4o-mini-tts`).
- **SiliconFlow zero-shot dialect (`dialect: "siliconflow"`)**: attaches
  `references: [{ audio: "data:<mime>;base64,<b64>", text: primaryRef.promptText }]` for
  `FunAudioLLM/CosyVoice2-0.5B` and `IndexTeam/IndexTTS-2` when no preset `voice` URI is bound.

### 6.2 IndexTTS-2 / 2.5 (`drivers/indextts.ts`)

- Targets local/LAN IndexTTS-2 & IndexTTS-2.5 FastAPI servers (`POST /tts` or `/v1/tts`).
- **Speaker / emotion decoupling**:
  - Speaker timbre always comes from `primaryRef` (`spk_audio_prompt`).
  - Emotion control selects the highest-precision representation available:
    1. Matched `emotionRefs[emotion]` clip -> `emo_audio_prompt` + `emo_alpha` (default `0.75`).
    2. Explicit or preset 8-dimensional `emo_vector` ordered
       `[happy, angry, sad, afraid, disgusted, melancholic, surprised, calm]` with `use_random: false`.
    3. `use_emo_text: true` + `emo_text` (`emo_alpha: 0.6`). Because IndexTTS-2.5 disables Qwen emotion
       inference unless started with `use_qwen_emo=True`, the driver catches HTTP 4xx/5xx responses
       mentioning `use_qwen_emo` / `emo_text` and automatically retries once with deterministic
       `emo_vector` fallback.
- **Speed mapping**: maps `speed` (`> 0`) to `duration_factor = Number((1 / speed).toFixed(3))`.

### 6.3 GPT-SoVITS `api_v2.py` (`drivers/gpt-sovits.ts`)

- Targets `api_v2.py` `POST /tts` with `{ text, text_lang, ref_audio_path, prompt_text, prompt_lang, text_split_method, speed_factor, media_type, streaming_mode: false }`.
- **Emotion reference switching**: because GPT-SoVITS couples speaker timbre and prosody in the
  reference clip, `emotionRefs[emotion]` (with its own exact `promptText` and `language`) replaces
  `primaryRef` when a matching emotion clip exists on the `VoiceProfile`.
- **Serialized weight switching**: when `providerBindings.gptSovits` specifies `gptWeightsPath` or
  `sovitsWeightsPath` differing from the backend's last active checkpoint pair, a per-backend
  `AsyncMutex` serializes `GET /set_gpt_weights` + `GET /set_sovits_weights` + `POST /tts` so
  concurrent synthesis turns never corrupt global model weights.
- **Cross-host reference audio resolution**: supports three modes without copying files manually:
  1. `remoteRefPath` override on `providerBindings.gptSovits`.
  2. Local shared directory staging (`context.media.stageToFile`) when GPT-SoVITS shares a host/volume.
  3. Short-lived (30 s), single-clip HMAC-SHA256 signed URL mounted on `context.ingress`
     (`GET /api/plugins/speech-generation/refs/:token`, `auth: { mode: "public" }`, requiring
     `"ingress.http"` + `"ingress.public"`).

### 6.4 Fish Audio `s3-pro` (`drivers/fish-audio.ts`)

- Calls `POST https://api.fish.audio/v1/tts` (or custom base URL) with `Authorization: Bearer <apiKey>`
  and header `model: s3-pro` (configurable to `s2-pro`; legacy `s1` is avoided ahead of its
  2026-12-31 retirement).
- **Zero-shot reference resolution**: uses explicit `providerBindings.fishAudio.referenceId` first,
  then `provider_voice_cache` (`sha256 -> remote_voice_id`), and otherwise sends inline
  `references: [{ audio: "<base64>", text: primaryRef.promptText }]`.
- **Inline expression tags**: sets `supportsInlineTags = true`, preserving/injecting `[happy]`,
  `[sad]`, `[angry]`, `[whisper]`, `[laughing]`, `[sigh]` expression tags at utterance boundaries.

## 7. Deterministic speech script sanitizer (`prepareSpeechScript`)

`plugins/speech-generation/src/script-sanitizer.ts` transforms assistant text or tool scripts before
synthesis:

1. Strips `<think>...</think>` blocks and fenced code blocks (` ```...``` `).
2. Replaces bare HTTP(S) URLs and Markdown links `[label](url)` (keeping `label`, dropping `url`).
3. Strips Markdown headings, emphasis markers, blockquotes, inline backtick delimiters (keeping short
   inline identifier words), and roleplay stage directions (`*...*`, `（...）` when matching action
   cues) while extracting an inferred emotion hint if none was explicitly supplied.
4. For `supportsInlineTags === false` drivers, strips `[happy]` / `[laughing]` / `[sigh]` tags from
   spoken text while harvesting the leading emotion tag; for `supportsInlineTags === true` (Fish
   Audio), normalizes known emotion hints into valid leading `[tag]` markers.
5. Enforces `maxChars` (`default: 600` for auto-voice, `2_500` for explicit `generate_speech`) and
   returns `{ skipped: true, reason }` when text is empty, code-only, or exceeds auto-voice limits.

## 8. Tools, RPCs, auto-voice, and WebUI

- **Model tool (`generate_speech`, canonical `speech-generation.generate_speech`)**:
  - Parameters: `text` (required), `emotion?`, `voiceProfileId?`, `backendId?`, `providerId?`,
    `modelId?`, `voice?`, `speed?`, `language?`, `deliver?: boolean` (default `true` when invoked in
    an active conversation so the synthesized voice bubble is delivered via
    `context.outbound.sendToConversation`, or `false` to return `tsukaima://media/<mediaId>` for
    explicit channel composition).
- **Optional auto-voice outbound mode (`autoReplyMode: "off" | "mirror-audio" | "always"`)**:
  - Default `"off"`. When `"mirror-audio"` (either globally, per-Persona, or per-conversation), if
    the triggering user message in the conversation contained an `"audio"` part and the assistant did
    not already call `generate_speech` during the turn, an `outbound.after_send` listener synthesizes
    the sanitized reply text and dispatches a follow-up voice bubble.
- **Plugin RPCs (`speech-generation.*`)**:
  - `profiles.list`, `profiles.upsert`, `profiles.delete`
  - `Upload/ingest reference clip`: `refs.uploadBase64` (stores clip in `context.media` as
    `kind: "audio"`, returns `{ mediaId, sha256, mimeType, sizeBytes }`)
  - `bindings.listConversations`, `bindings.setConversation`
  - `backends.listModels`
  - `synthesizePreview` (returns `{ mediaId, mimeType, durationMs, providerId, modelId, sanitizedText }`)
  - `turnContext` (concise active Persona voice + `generate_speech` availability hint for
    `apps/server/src/lifecycle/context-hints.ts`)
- **WebUI**:
  - `apps/web/src/routes/(messaging)/_modules/ui-message-view.tsx` renders an inline `<audio controls>`
    player (`runtimeUrl("/media/<mediaId>")`) with transcript subtitle whenever an `"audio"`
    `MessagePart` carries a stored `mediaId`.
  - Bilingual (`en` / `zh-cn`) plugin console (`plugins/speech-generation/src/ui.tsx` +
    `ui-profiles-section.tsx`, each strictly `< 450` lines) for configuring TTS backends, managing
    `VoiceProfile`s & uploading zero-shot reference clips, binding Personas/conversations, and
    auditioning live previews.

## 9. Phase 2: WebUI voice UX and real-time full-duplex voice over `context.ingress`

Phase 2 completes both interactive WebUI voice authoring and real-time full-duplex voice calls on
top of `context.ingress` without opening extra ports:

- **WebUI voice UX**:
  - Inline Persona voice binding & live audition inside Prompt Settings (`PersonaVoiceFields`) and
    per-session conversation voice override inside the Session Inspector (`SessionVoiceOverrideCard`).
  - Browser waveform reference clip trimmer & microphone recorder (`audio-wav-trim.ts` +
    `SpeechClipTrimmer`) supporting frame-accurate 16-bit WAV slicing for `primaryRef` and
    per-emotion `emotionRefs`.
  - Chat composer microphone recorder (`VoiceComposerButton` + `speech-generation.transcribe` RPC +
    `sessions.send` optional `parts`) supporting both draft transcription and voice-bubble delivery
    that triggers `mirror-audio` Persona replies.

- **Transport**: `context.ingress.registerWebSocket("/stream", { auth: { mode: "scoped", scope: "ingress:speech-generation" } })`
  at `/ws/plugins/speech-generation/stream` (authenticated via Better Auth admin session or
  `tsk_m_*` machine token).
- **Framing**: JSON control frames (`session.start`, `vad.speech_start`, `vad.speech_end`,
  `tts.sentence_start`, `tts.interrupt`) multiplexed with binary 20 ms Opus / 16 kHz PCM audio frames.
- **Barge-in & streaming TTS**: server-side VAD triggers an `AbortController` canceling the in-flight
  LLM + TTS stream within `< 150 ms` on user interruption; assistant text tokens pipe through a
  punctuation sentence splitter (`[。！？.!?\n]`) into streaming GPT-SoVITS / Fish Audio WebSocket /
  OpenAI PCM chunks.

## 10. Acceptance criteria and required tests

1. `"audio.tts"` appears in `MODEL_ROUTING_ROLES` and WebUI Model Routing cards; `AiProviderRegistry`
   synthesizes speech via `/audio/speech` (including SiliconFlow `references`) and transcribes audio
   with container-matching multipart filenames (`audio.mp3`, `audio.wav`, `audio.ogg`).
2. `OneBotChannel.fetchMedia` resolves `type: "audio"` via `get_record` (`mp3` -> `wav` -> `get_file`),
   and `ONEBOT_AUDIO_TRANSCRIBE_BINDING` honors `"audio.transcribe"` primary/fallback routing policies
   and records `"audio"` usage in `ModelUsageLedger`.
3. `PersonaSummary` and `personas.upsert` persist and return optional `voice` bindings inside
   `personas.behavior_json`; `PERSONA_VOICE_RESOLVER_BINDING` resolves the active Persona voice across
   `conversation -> chat-object -> chat-kind -> global` scopes.
4. `@tsukaima-plugin/speech-generation` passes unit and integration tests covering:
   - `prepareSpeechScript` Markdown/code/URL/RP sanitization and per-driver inline tag compilation;
   - 4-tier voice resolution cascade (`tool override > conversation > active Persona > default`);
   - All 4 TTS drivers (OpenAI/SiliconFlow, IndexTTS-2/2.5 including `use_qwen_emo` fallback and
     `duration_factor`, GPT-SoVITS `api_v2` including emotion ref switching, weight-switch mutex, and
     HMAC-signed `context.ingress` ref audio URL, and Fish Audio `s3-pro` header + `[tag]` injection);
   - `generate_speech` media storage, outbound delivery, and bilingual (`en` / `zh-cn`) WebUI panel SSR.
5. Every new and modified file passes `bun run check:budget`, `oxlint`, `oxfmt --check`, all four
   `tsc --noEmit` targets, `vite build`, and `bun run check:secrets`.
