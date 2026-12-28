import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultConversationPolicy } from "@tsukaima/contracts";

const mockMessages: Record<string, (...args: never[]) => string> = {
		cancel: () => "Cancel",
		close: () => "Close",
		policy_builtin: () => "Built-in",
		prompts_agent_access: () => "Allow Tsukaima to edit",
		prompts_agent_description: () => "Lets the agent update prompts.",
		prompts_builtin: () => "Built-in version",
		prompts_empty: () => "Empty",
		prompts_reset: () => "Reset to built-in",
		prompts_save: () => "Save",
		settings_models_provider_disabled: () => "Disabled",
		settings_personas_back_list: () => "Back to personas",
		settings_personas_enabled: () => "Enabled",
		settings_personas_prompt_conflict: () => "This prompt was changed elsewhere.",
		settings_personas_prompt_show_latest: () => "Show latest",
		settings_personas_state_builtin: () => "Built in",
		settings_personas_state_edited: () => "Edited",
		settings_sessions_preview_delta_faster: ({ seconds }: Record<string, string>) =>
			`Starts ${seconds}s faster than saved`,
		settings_sessions_preview_delta_heading: () => "Compared to saved",
		settings_sessions_preview_delta_slower: ({ seconds }: Record<string, string>) =>
			`Starts ${seconds}s slower than saved`,
		settings_sessions_preview_sec_tick: ({ seconds }: Record<string, string>) => `${seconds}s`,
		settings_sessions_builtin_value: ({ value }: Record<string, string>) => `Built in: ${value}`,
		settings_sessions_more_when_to_speak: () => "More when to speak",
		settings_sessions_more_pace: () => "More pace",
		settings_sessions_more_interruptions: () => "Interruptions",
		settings_sessions_more_memory: () => "More memory and context",
		settings_sessions_more_expression: () => "More expression",
		settings_sessions_quiet_to: () => "to",
		settings_sessions_private_hint: () => "Choose which direct chats get replies",
		settings_sessions_rate_limit_hint: () => "Extra messages queue; none are dropped",
		settings_sessions_burst_settle_hint: () => "How long to wait after the last message",
		settings_sessions_burst_max_wait_hint: () => "Reply starts here even if they keep typing",
		settings_sessions_send_interval_hint: () => "Pause between consecutive bubbles",
		chats_behaviour_speak_off: () => "Only when mentioned",
		chats_behaviour_speak_throttled: () => "Balanced",
		chats_behaviour_speak_always: () => "Every message",
		access_open: () => "Open",
		access_allowlist: () => "Allowlist only",
		access_disabled: () => "Disabled",
		chats_policy_unit_times: () => "times",
		chats_policy_unit_seconds: () => "s",
		policy_recent_activity: () => "In groups",
		policy_recent_activity_hint: () => "Always responds when mentioned",
		policy_private_access: () => "In direct chats",
		policy_rate_limit: () => "Replies per minute",
		policy_quiet_hours: () => "Quiet hours",
		policy_quiet_start: () => "Quiet hours start",
		policy_quiet_end: () => "Quiet hours end",
		settings_sessions_preview_heading: () => "Two messages in a row",
		settings_sessions_preview_illustration: () => "Illustration",
		settings_sessions_preview_msg1: () => "First",
		settings_sessions_preview_msg2: () => "Second",
		settings_sessions_preview_quiet: ({ seconds }: Record<string, string>) =>
			`Quiet ${seconds}s`,
		settings_sessions_preview_reply: () => "Reply starts",
		settings_sessions_preview_separate: ({ seconds }: Record<string, string>) =>
			`Handled separately; reply starts ${seconds}s after the second message.`,
		settings_sessions_preview_together: ({ seconds }: Record<string, string>) =>
			`Handled together; reply starts ${seconds}s after the second message.`,
		settings_sessions_unaffected_empty: () => "None",
		settings_sessions_unaffected_hint: () => "These sessions override defaults individually.",
		settings_personas_empty_title: () => "No personas yet",
		settings_personas_group_personas: () => "Personas",
		settings_personas_group_prompts: () => "System prompts",
		prompts_create_persona: () => "New persona",
		shell_settings_personas: () => "Personas and prompts",
		shell_nav_settings: () => "Settings",
		settings_sessions_unaffected_title: () => "Unaffected sessions",
	};

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(mockMessages, {
		get: (target, key: string) => target[key] ?? (() => key),
	}),
}));

// Spread the real module: a partial mock breaks every other router import that shares it.
const actualRouter = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({ children, to }: { children: React.ReactNode; to?: string }) => (
		<a href={to}>{children}</a>
	),
}));

mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({ connected: true, disconnected: false, lastEventAt: null, retry: () => {} }),
}));

const {
	applyCompactionPreset,
	computeBurstPreview,
	countChangedAgainstBuiltin,
	detectCompactionPreset,
	formatBuiltinValue,
	isInterruptionField,
	matchesPolicySearch,
} = await import("./policy-defaults-helpers.ts");
const { PolicyPreviewPanel } = await import("./policy-preview-panel.tsx");
const { PolicyFieldRow, normalizeQuietHours } = await import(
	"../../_modules/policy/field-catalog-renderer"
);
const { PolicyGroupCard } = await import("./policy-group-card.tsx");
const { PromptEditorView } = await import("./prompt-editor-view.tsx");
const { PersonasListColumn } = await import("./personas-list-column.tsx");
const { fieldsForGroup } = await import("../../_modules/policy/field-catalog");

describe("policy defaults helpers", () => {
	test("detects and applies compaction presets", () => {
		const balanced = structuredClone(defaultConversationPolicy);
		expect(detectCompactionPreset(balanced)).toBe("balanced");
		const agg = applyCompactionPreset(balanced, "aggressive");
		expect(detectCompactionPreset(agg)).toBe("aggressive");
		expect(
			detectCompactionPreset({
				...balanced,
				compaction: { ...balanced.compaction, reserveTokens: 12345 },
			}),
		).toBe("custom");
	});

	test("computes burst preview merged vs separate", () => {
		const merged = computeBurstPreview({
			...defaultConversationPolicy,
			pacing: {
				...defaultConversationPolicy.pacing,
				burstSettleMs: 2_000,
				burstMaxWaitMs: 5_000,
			},
		});
		expect(merged.merged).toBe(true);
		expect(merged.replyStartSec).toBe(3);

		const separate = computeBurstPreview({
			...defaultConversationPolicy,
			pacing: {
				...defaultConversationPolicy.pacing,
				burstSettleMs: 500,
				burstMaxWaitMs: 5_000,
			},
		});
		expect(separate.merged).toBe(false);
		expect(separate.replyStartSec).toBe(1.5);
	});

	test("formats built-in values and detects changed count and interruption fields", () => {
		expect(countChangedAgainstBuiltin(defaultConversationPolicy)).toBe(0);
		expect(
			isInterruptionField({
				key: "sidechat.enabled",
				group: "pace",
				kind: "switch",
				label: () => "Sidechat",
			}),
		).toBe(true);
		expect(
			isInterruptionField({
				key: "pacing.typingEnabled",
				group: "pace",
				kind: "switch",
				label: () => "Typing",
			}),
		).toBe(false);
		expect(
			formatBuiltinValue(
				{
					key: "pacing.burstSettleMs",
					group: "pace",
					kind: "number",
					displayScale: 1 / 1000,
					unit: () => "s",
					label: () => "Wait",
				},
				1200,
			),
		).toBe("1.2 s");
		const quietHours = {
			key: "pacing.quietHours",
			group: "whenToSpeak",
			kind: "quiet-hours",
			label: () => "Quiet hours",
		} as const;
		expect(formatBuiltinValue(quietHours, undefined)).toBe(
			formatBuiltinValue(quietHours, { enabled: false, endHour: 7, startHour: 22 }),
		);
		expect(formatBuiltinValue(quietHours, undefined)).not.toBe("—");
		expect(
			matchesPolicySearch(
				{
					key: "pacing.burstSettleMs",
					group: "pace",
					kind: "number",
					label: () => "Wait for them to finish",
				},
				"burst",
			),
		).toBe(true);
	});
});

describe("policy preview panel", () => {
	test("renders illustration tag, burst copy, and overridden sessions (P-SE-15)", () => {
		const html = renderToStaticMarkup(
			<PolicyPreviewPanel
				draft={defaultConversationPolicy}
				saved={defaultConversationPolicy}
				dirty={false}
				overridden={[{ conversationId: "c1", title: "Weekend Group" }]}
			/>,
		);
		expect(html).toContain("Illustration");
		expect(html).toContain("Unaffected sessions");
		expect(html).toContain("Weekend Group");
		expect(html).toContain(">0s<");
	});
});

describe("policy group card (SettingsPolicy board)", () => {
	test("renders segmented controls and built-in marker when differing from default", () => {
		const modifiedPolicy = {
			...defaultConversationPolicy,
			pacing: {
				...defaultConversationPolicy.pacing,
				maxRepliesPerMinute: 12,
			},
		};
		const common = fieldsForGroup("whenToSpeak").filter((field) => field.common === true);
		const html = renderToStaticMarkup(
			<PolicyGroupCard
				group={{ id: "whenToSpeak", label: () => "When to speak" }}
				common={common}
				morePace={[]}
				interruptions={[]}
				draft={modifiedPolicy}
				showCompactionPreset={false}
				forceOpen={false}
				disabled={false}
				onChange={() => {}}
				onSwitchImmediate={() => {}}
				modifiedText={(field, baseValue) => `Built in: ${formatBuiltinValue(field, baseValue)}`}
			/>,
		);
		expect(html).toContain('role="radiogroup"');
		expect(html).toContain("Only when mentioned");
		expect(html).toContain("Allowlist only");
		expect(html).toContain(`Built in: ${defaultConversationPolicy.pacing.maxRepliesPerMinute} times`);
	});

	test("normalizes quiet hours from shared schema defaults when missing or partial", () => {
		expect(normalizeQuietHours(undefined)).toEqual({
			enabled: false,
			startHour: 22,
			endHour: 7,
		});
		expect(normalizeQuietHours({ enabled: true })).toEqual({
			enabled: true,
			startHour: 22,
			endHour: 7,
		});
		const quietField = fieldsForGroup("whenToSpeak").find(
			(field) => field.key === "pacing.quietHours",
		)!;
		const partialPolicy = {
			...defaultConversationPolicy,
			pacing: {
				...defaultConversationPolicy.pacing,
				quietHours: { enabled: true } as { enabled: boolean; startHour: number; endHour: number },
			},
		};
		const html = renderToStaticMarkup(
			<PolicyFieldRow
				field={quietField}
				draft={partialPolicy}
				baseline={defaultConversationPolicy}
				onChange={() => {}}
				onSwitchImmediate={() => {}}
			/>,
		);
		expect(html).toContain("22:00");
		expect(html).toContain("07:00");
		expect(html).not.toContain("undefined");
	});
});

describe("prompt editor conflict state (P-SE-25, P-SE-29)", () => {
	test("shows conflict banner with Show latest action", () => {
		const html = renderToStaticMarkup(
			<PromptEditorView
				promptKey="chat-system"
				label="Chat prompt"
				defaultText="Default text"
				override="Custom text"
				agentAccess={false}
				agentAccessPending={false}
				saving={false}
				conflict
				compact={false}
				onBack={() => {}}
				onSave={async () => true}
				onReset={() => {}}
				onShowLatest={() => {}}
				onToggleAgentAccess={() => {}}
			/>,
		);
		expect(html).toContain("This prompt was changed elsewhere.");
		expect(html).toContain("Show latest");
		expect(html).toContain("Edited");
	});
});

describe("personas list column (S9, P-SE-55)", () => {
	test("renders group counts and empty state with New persona action", () => {
		const html = renderToStaticMarkup(
			<PersonasListColumn
				personas={[]}
				personasLoading={false}
				personasError={null}
				onRetryPersonas={() => {}}
				sessionCounts={new Map()}
				prompts={[]}
				promptKeys={["chat-system", "coding-system"]}
				promptLabel={(key) => key}
				promptsError={null}
				onRetryPrompts={() => {}}
				compact={false}
				disconnected={false}
				onSelectPersona={() => {}}
				onSelectPrompt={() => {}}
				onBackSettings={() => {}}
			/>,
		);
		expect(html).toContain("No personas yet");
		expect(html).toContain("New persona");
		expect(html).toContain(">0<");
		expect(html).toContain(">2<");
	});
});
