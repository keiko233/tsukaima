import type {
	DualFenceToken,
	LiveTransportKind,
	OutputCoordinateFrame,
	RealtimeApprovalResolveInput,
	RealtimePendingApproval,
	RealtimeSessionCreateParams,
	RealtimeSessionSummary,
	RealtimeSessionTicket,
	RealtimeStopSessionOutput,
	RealtimeTokenRefreshOutput,
	RealtimeToolInvokeInput,
} from "@tsukaima/contracts";

export interface RealtimeAdminCaller {
	readonly isAdmin: boolean;
	readonly operatorId: string;
}

export interface RealtimePortFunctionResult {
	readonly callId: string;
	readonly isError: boolean;
	readonly name: string;
	readonly result: unknown;
}

export interface RealtimeAdminPort {
	createSession(
		input: RealtimeSessionCreateParams,
		caller: RealtimeAdminCaller,
	): Promise<RealtimeSessionTicket>;
	invokeTool(input: RealtimeToolInvokeInput): Promise<RealtimePortFunctionResult>;
	listSessions(): readonly RealtimeSessionSummary[];
	refreshToken(realtimeSessionId: string): Promise<RealtimeTokenRefreshOutput>;
	resolveApproval(input: RealtimeApprovalResolveInput): Promise<RealtimePortFunctionResult>;
	status(realtimeSessionId: string): RealtimeSessionSummary | null;
	stopSession(
		realtimeSessionId: string,
	): Promise<RealtimeStopSessionOutput & { readonly usage?: unknown }>;
}

export type RealtimeClientControlMessage =
	| { readonly type: "ping" }
	| { readonly type: "pong" }
	| { readonly data: string; readonly type: "audio" }
	| {
			readonly data: string;
			readonly mimeType?: string | undefined;
			readonly type: "video";
	  };

export type RealtimeControlServerEvent =
	| {
			readonly heartbeatIntervalMs: number;
			readonly realtimeSessionId: string;
			readonly transport: LiveTransportKind;
			readonly type: "realtime.ready";
	  }
	| { readonly type: "realtime.ping" }
	| { readonly type: "realtime.pong" }
	| {
			readonly activeAppId: string;
			readonly capturedAtMs: number;
			readonly dualFence: DualFenceToken;
			readonly focusWindowHash: string;
			readonly frameSeq: number;
			readonly imageBase64: string;
			readonly imageMime: "image/jpeg" | "image/png" | "image/webp";
			readonly outputFrame: OutputCoordinateFrame;
			readonly realtimeSessionId: string;
			readonly targetId: string;
			readonly type: "realtime.frame";
	  }
	| {
			readonly activeAppId: string;
			readonly capturedAtMs: number;
			readonly frameSeq: number;
			readonly reason: string;
			readonly realtimeSessionId: string;
			readonly targetId: string;
			readonly type: "realtime.frame.privacy_blocked";
	  }
	| {
			readonly callId: string;
			readonly isError: boolean;
			readonly name: string;
			readonly realtimeSessionId: string;
			readonly result: Record<string, unknown>;
			readonly type: "realtime.tool_result";
	  }
	| {
			readonly pendingApproval: RealtimePendingApproval | null;
			readonly realtimeSessionId: string;
			readonly type: "realtime.approval";
	  }
	| {
			readonly data: string;
			readonly format: "s16le";
			readonly realtimeSessionId: string;
			readonly sampleRateHz: 24_000;
			readonly type: "realtime.audio.output";
	  }
	| {
			readonly flushedBytes: number;
			readonly realtimeSessionId: string;
			readonly type: "realtime.audio.interrupted";
	  }
	| {
			readonly reason: string;
			readonly realtimeSessionId: string;
			readonly type: "realtime.session.closed";
	  };

export interface RealtimeControlSocket {
	close(code?: number, reason?: string): void;
	send(event: RealtimeControlServerEvent): void;
}

export interface RealtimeRoutesPort {
	detachControlSocket(realtimeSessionId: string): Promise<void> | void;
	heartbeat(realtimeSessionId: string): boolean;
	receiveControlMessage(
		realtimeSessionId: string,
		message: RealtimeClientControlMessage,
	): Promise<void> | void;
	status(realtimeSessionId: string): RealtimeSessionSummary | null;
	subscribeControlSocket(realtimeSessionId: string, socket: RealtimeControlSocket): boolean;
	teardownByToken(
		realtimeSessionId: string,
		teardownToken: string,
	): Promise<RealtimeStopSessionOutput>;
}

export interface RealtimeRuntimePort extends RealtimeAdminPort, RealtimeRoutesPort {}
