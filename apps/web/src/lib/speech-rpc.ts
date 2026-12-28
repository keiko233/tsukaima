import type { ConversationVoiceBinding, VoiceProfile } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";

export const SPEECH_PLUGIN_ID = "speech-generation";

export const SPEECH_RPC = {
	bindingsSetConversation: "speech-generation.bindings.setConversation",
	profilesList: "speech-generation.profiles.list",
	snapshot: "speech-generation.snapshot",
	synthesizePreview: "speech-generation.synthesizePreview",
	transcribe: "speech-generation.transcribe",
} as const;

export interface SpeechSnapshotResponse {
	readonly conversationBindings?: readonly ConversationVoiceBinding[];
	readonly profiles?: readonly VoiceProfile[];
}

export async function callSpeechRpc<T = unknown>(
	method: (typeof SPEECH_RPC)[keyof typeof SPEECH_RPC],
	input: Record<string, unknown> = {},
): Promise<T> {
	return (await orpc.admin.plugins.rpc.call({
		input,
		method,
		pluginId: SPEECH_PLUGIN_ID,
	})) as T;
}

export async function fetchSpeechSnapshot(): Promise<SpeechSnapshotResponse> {
	return await callSpeechRpc<SpeechSnapshotResponse>(SPEECH_RPC.snapshot, {});
}

export async function setConversationVoiceBinding(input: {
	readonly autoReplyMode: "inherit" | "off" | "mirror-audio" | "always";
	readonly conversationId: string;
	readonly voiceProfileId: string | null;
}): Promise<unknown> {
	return await callSpeechRpc(SPEECH_RPC.bindingsSetConversation, input);
}
