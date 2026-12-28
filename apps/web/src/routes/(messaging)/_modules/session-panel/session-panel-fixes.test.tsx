import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

// Spread the real module: a partial mock breaks every other router import that shares it.
const actualRouter = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({
		children,
		to,
		params,
		className,
	}: {
		children?: React.ReactNode;
		to?: string;
		params?: Record<string, string>;
		className?: string;
	}) => (
		<a
			href={to?.replace("$mediaId", params?.mediaId ?? "")}
			className={className}
		>
			{children}
		</a>
	),
}));

mock.module("@/lib/runtime-url", () => ({
	runtimeUrl: (path: string) => `http://127.0.0.1:7420${path}`,
}));

mock.module("@/paraglide/messages", () => ({
	m: {
		chats_behaviour_following_default: () => "Default",
		chats_behaviour_modified: () => "Modified",
		chats_behaviour_persona_inherit: () => "Follow default",
		chats_behaviour_persona_voice: () => "Persona and voice",
		chats_behaviour_reset_field: () => "Reset to default",
		chats_behaviour_voice_auto: () => "Voice replies",
		chats_behaviour_voice_profile: () => "Voice profile",
		chats_voice_load_failed: () => "Could not load voice profiles",
		library_memories_scope_conversation: () => "Chats",
		library_memories_scope_ephemeral: () => "Temporary",
		library_memories_scope_global: () => "Global",
		library_memories_scope_persona: () => "Personas",
		library_memories_scope_project: () => "Projects",
		library_memories_scope_user: () => "People",
		persona_voice_mode_always: () => "Always",
		persona_voice_mode_inherit: () => "Inherit",
		persona_voice_mode_mirror: () => "Mirror",
		persona_voice_mode_off: () => "Off",
		policy_persona: () => "Persona",
		session_voice_follow_persona: () => "Follow persona",
	},
}));

const { INHERIT_VALUE, PersonaVoiceRow } = await import("./persona-voice-row");
const { memoryScopeLabel, RelatedMediaTile } = await import("./related-media-tile");

describe("PersonaVoiceRow (C10, C11)", () => {
	test("shows an error state with retry when voice snapshot fails instead of vanishing", () => {
		const html = renderToStaticMarkup(
			<PersonaVoiceRow
				personas={[]}
				personaDraft={INHERIT_VALUE}
				personaBaseline={INHERIT_VALUE}
				voiceProfiles={[]}
				voiceProfileDraft=""
				voiceModeDraft="inherit"
				voiceExisting={undefined}
				voiceError="Unknown RPC method"
				onRetryVoice={() => {}}
				disabled={false}
				onlyModified={false}
				onPersonaChange={() => {}}
				onVoiceProfileChange={() => {}}
				onVoiceModeChange={() => {}}
			/>,
		);
		expect(html).toContain("Could not load voice profiles");
		expect(html).toContain("Unknown RPC method");
		// Unchanged row shows muted Default on the right (C11).
		expect(html).toContain("Default");
		expect(html).not.toContain("Modified");
	});
});

describe("Related media and memory scopes (S3)", () => {
	test("renders video tiles with <video> and links to /library/media/$mediaId", () => {
		const videoHtml = renderToStaticMarkup(
			<RelatedMediaTile item={{ id: "vid-1", kind: "video" }} />,
		);
		expect(videoHtml).toContain("<video");
		expect(videoHtml).not.toContain("<img");
		expect(videoHtml).toContain('href="/library/media/vid-1"');

		const audioHtml = renderToStaticMarkup(
			<RelatedMediaTile item={{ id: "aud-1", kind: "audio" }} />,
		);
		expect(audioHtml).not.toContain("<img");
		expect(audioHtml).toContain('href="/library/media/aud-1"');
	});

	test("localizes memory scope words", () => {
		expect(memoryScopeLabel("conversation")).toBe("Chats");
		expect(memoryScopeLabel("user")).toBe("People");
		expect(memoryScopeLabel("project")).toBe("Projects");
		expect(memoryScopeLabel("persona")).toBe("Personas");
		expect(memoryScopeLabel("global")).toBe("Global");
		expect(memoryScopeLabel("ephemeral")).toBe("Temporary");
	});
});
