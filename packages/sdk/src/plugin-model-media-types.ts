export interface PluginImageReference {
	readonly bytes: Uint8Array;
	readonly mimeType: string;
}

export interface PluginImageGenerateRequest {
	readonly providerId?: string;
	readonly modelId?: string;
	readonly prompt: string;
	readonly negativePrompt?: string;
	readonly size?: string;
	readonly aspectRatio?: string;
	readonly count?: number;
	readonly referenceImages?: readonly PluginImageReference[];
	readonly seed?: number;
	readonly signal?: AbortSignal;
}

export interface PluginGeneratedImage {
	readonly bytes?: Uint8Array;
	readonly url?: string;
	readonly mimeType: string;
	readonly width?: number;
	readonly height?: number;
	readonly revisedPrompt?: string;
}

export interface PluginImageGenerateResult {
	readonly providerId: string;
	readonly modelId: string;
	readonly images: readonly PluginGeneratedImage[];
}

export interface PluginImageGeneratePort {
	generateImage(
		request: PluginImageGenerateRequest,
	): Promise<PluginImageGenerateResult> | PluginImageGenerateResult;
}

export interface PluginVideoGenerateRequest {
	readonly providerId?: string;
	readonly modelId?: string;
	readonly prompt: string;
	readonly negativePrompt?: string;
	readonly aspectRatio?: string;
	readonly durationSeconds?: number;
	readonly resolution?: string;
	readonly referenceImages?: readonly PluginImageReference[];
	readonly seed?: number;
	readonly signal?: AbortSignal;
}

export interface PluginVideoJobHandle {
	readonly providerId: string;
	readonly modelId: string;
	readonly jobId: string;
	readonly pollAfterMs?: number;
}

export interface PluginGeneratedVideo {
	readonly bytes?: Uint8Array;
	readonly url?: string;
	readonly mimeType: string;
	readonly durationMs?: number;
	readonly width?: number;
	readonly height?: number;
}

export type PluginVideoJobStatus =
	| {
			readonly status: "queued" | "running";
			readonly progress?: number;
			readonly pollAfterMs?: number;
	  }
	| { readonly status: "succeeded"; readonly video: PluginGeneratedVideo }
	| { readonly status: "failed"; readonly error: string; readonly retryable?: boolean };

export interface PluginVideoGeneratePort {
	submitVideoJob(
		request: PluginVideoGenerateRequest,
	): Promise<PluginVideoJobHandle> | PluginVideoJobHandle;
	pollVideoJob(
		handle: PluginVideoJobHandle,
		signal?: AbortSignal,
	): Promise<PluginVideoJobStatus> | PluginVideoJobStatus;
	cancelVideoJob?(handle: PluginVideoJobHandle): Promise<void> | void;
}

export interface PluginWorkspaceToolHandlers {
	readonly authorizePermission?: (input: {
		readonly kind?: string | undefined;
		readonly path?: string | undefined;
		readonly rawInput?: unknown;
		readonly title?: string | undefined;
	}) => boolean | Promise<boolean>;
	readonly executeCommand?: (input: {
		readonly args?: readonly string[] | undefined;
		readonly command: string;
		readonly cwd?: string | undefined;
		readonly env?: Readonly<Record<string, string>> | undefined;
		readonly outputByteLimit?: number | undefined;
		readonly signal?: AbortSignal | undefined;
	}) => Promise<{
		readonly exitCode: number | null;
		readonly output: string;
		readonly signal?: string | null | undefined;
		readonly truncated?: boolean | undefined;
	}>;
	readonly readTextFile?: (input: {
		readonly limit?: number | undefined;
		readonly line?: number | undefined;
		readonly path: string;
	}) => Promise<{ readonly content: string }>;
	readonly writeTextFile?: (input: {
		readonly content: string;
		readonly path: string;
	}) => Promise<void>;
}

export type PluginWorkspaceTurnEvent =
	| { readonly delta: string; readonly type: "thinking_delta" }
	| { readonly delta: string; readonly type: "text_delta" }
	| {
			readonly argumentsText?: string | undefined;
			readonly callId: string;
			readonly toolName: string;
			readonly type: "tool_start";
	  }
	| {
			readonly callId: string;
			readonly output: string;
			readonly type: "tool_update";
	  }
	| {
			readonly callId: string;
			readonly output: string;
			readonly type: "tool_end";
	  };

export interface PluginWorkspaceArtifact {
	readonly bytes: Uint8Array;
	readonly fileName?: string | undefined;
	readonly mimeType: string;
}

export interface PluginWorkspaceTurnRequest {
	readonly cwd: string;
	readonly modelId?: string | undefined;
	readonly onEvent?: ((event: PluginWorkspaceTurnEvent) => void) | undefined;
	readonly previousTranscript?: string | undefined;
	readonly prompt: string;
	readonly referenceImages?: readonly PluginImageReference[] | undefined;
	readonly sessionKey?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly systemPrompt?: string | undefined;
	readonly thinkingLevel?: string | undefined;
	readonly toolHandlers?: PluginWorkspaceToolHandlers | undefined;
	readonly workspaceKind: "coding" | "sandbox";
}

export interface PluginWorkspaceTurnResult {
	readonly aborted: boolean;
	readonly assistantText: string;
	readonly audios?: readonly PluginWorkspaceArtifact[] | undefined;
	readonly images?: readonly PluginWorkspaceArtifact[] | undefined;
	readonly modelId: string;
	readonly providerId: string;
	readonly stopReason?: string | undefined;
	readonly toolCalls?: number | undefined;
	readonly toolErrors?: number | undefined;
	readonly videos?: readonly PluginWorkspaceArtifact[] | undefined;
}
