import type {
	ActionReliabilityMode,
	LiveThinkingLevel,
	LiveTransportKind,
} from "@tsukaima/contracts";

export type PluginLiveTransportKind = LiveTransportKind;

export type PluginLiveThinkingLevel = LiveThinkingLevel;

export type PluginLiveActionReliabilityMode = ActionReliabilityMode;

export interface PluginLiveInteractionCapabilities {
	readonly emitsOutputInterrupted: boolean;
	readonly supportsDiscreteTextInput: boolean;
	readonly supportsFullDuplex: boolean;
}

export interface PluginLiveInteractionContentPart {
	readonly text: string;
	readonly type: "text";
}

export interface PluginLiveInteractionStep {
	readonly content: readonly PluginLiveInteractionContentPart[];
	readonly type: "user_input" | "model_output";
}

export interface PluginLiveInteractionTool {
	readonly description: string;
	readonly name: string;
	readonly parameters: Readonly<Record<string, unknown>>;
}

export interface PluginLiveCreateInteractionRequest {
	readonly actionReliabilityMode?: PluginLiveActionReliabilityMode | undefined;
	readonly enableVideo?: boolean | undefined;
	readonly inputSteps?: readonly PluginLiveInteractionStep[] | undefined;
	readonly languageCode?: string | undefined;
	readonly modelId?: string | undefined;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly systemInstruction: string;
	readonly thinkingLevel?: PluginLiveThinkingLevel | undefined;
	readonly tools?: readonly PluginLiveInteractionTool[] | undefined;
	readonly transport: PluginLiveTransportKind;
	readonly voiceName?: string | undefined;
}

export interface PluginLiveCreateInteractionResult {
	readonly capabilities: PluginLiveInteractionCapabilities;
	readonly interactionId: string;
	readonly modelId: string;
	readonly providerId: string;
	readonly webrtcEndpointUrl?: string | undefined;
}

export interface PluginLiveMintEphemeralTokenRequest {
	readonly interactionId: string;
	readonly maxDurationSeconds?: number | undefined;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
}

export interface PluginLiveMintEphemeralTokenResult {
	readonly authToken: string;
	readonly expiresAt: string;
}

export interface PluginLiveRevokeEphemeralTokenRequest {
	readonly authToken: string;
	readonly interactionId: string;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
}

export interface PluginLiveRevokeEphemeralTokenResult {
	readonly revoked: boolean;
}

export interface PluginLiveCancelInteractionRequest {
	readonly interactionId: string;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
}

export interface PluginLiveCancelInteractionResult {
	readonly cancelled: boolean;
	readonly fallbackUsed: boolean;
}

export type PluginLiveServerSocketData = string | Uint8Array | ArrayBuffer;

export interface PluginLiveServerSocketCloseEvent {
	readonly code: number;
	readonly reason: string;
}

export interface PluginLiveOpenServerWebSocketRequest {
	readonly interactionId: string;
	readonly onClose?: ((event: PluginLiveServerSocketCloseEvent) => void) | undefined;
	readonly onError?: ((error: Error) => void) | undefined;
	readonly onMessage: (data: PluginLiveServerSocketData) => void;
	readonly providerId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
}

export interface PluginLiveServerWebSocket {
	close(code?: number | undefined, reason?: string | undefined): void;
	send(data: PluginLiveServerSocketData): void;
}

/**
 * Optional Live Interactions port on a model provider. The host creates one interaction per
 * realtime session, mints/revokes interaction-scoped tokens, and opens a server WebSocket only for
 * the `server_ws` transport.
 */
export interface PluginLiveSessionProvider {
	createLiveInteraction(
		request: PluginLiveCreateInteractionRequest,
	): Promise<PluginLiveCreateInteractionResult> | PluginLiveCreateInteractionResult;
	mintLiveEphemeralToken(
		request: PluginLiveMintEphemeralTokenRequest,
	): Promise<PluginLiveMintEphemeralTokenResult> | PluginLiveMintEphemeralTokenResult;
	revokeLiveEphemeralToken(
		request: PluginLiveRevokeEphemeralTokenRequest,
	): Promise<PluginLiveRevokeEphemeralTokenResult> | PluginLiveRevokeEphemeralTokenResult;
	cancelLiveInteraction(
		request: PluginLiveCancelInteractionRequest,
	): Promise<PluginLiveCancelInteractionResult> | PluginLiveCancelInteractionResult;
	/**
	 * Resolves once the authenticated WebSocket is open so the caller can immediately send the
	 * `interaction.connect` handshake.
	 */
	openLiveServerWebSocket(
		request: PluginLiveOpenServerWebSocketRequest,
	): Promise<PluginLiveServerWebSocket> | PluginLiveServerWebSocket;
}
