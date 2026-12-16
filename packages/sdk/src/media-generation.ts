/**
 * Structural form of a host routing policy entry. Kept independent of `@tsukaima/core` so the
 * SDK never depends on the durable runtime.
 */
export interface PluginRoutingPolicyRef {
	readonly modelId: string;
	readonly providerId: string;
}

export interface PluginRoutingPolicy {
	readonly capability: string;
	readonly primary: PluginRoutingPolicyRef;
	readonly fallbacks?: readonly PluginRoutingPolicyRef[];
}

/**
 * Bounded host bindings for the built-in media generation plugins.
 *
 * The plugins own their configuration, tool descriptions, and provider filtering; the host
 * still owns routing policy, the durable usage ledger, and turn-context hints. Third-party
 * plugins never receive these ports because `PluginDependencyBag` is built-in only.
 */
export const MEDIA_ROUTING_POLICIES_BINDING = "tsukaima.media.routingPolicies";
export const MEDIA_USAGE_RECORDER_BINDING = "tsukaima.media.recordUsage";
export const MEDIA_TURN_HINTS_BINDING = "tsukaima.media.turnHints";
export const MEDIA_VIDEO_FRAMES_BINDING = "media-understanding.videoFrames";

/** Read-only view of the active model routing policies (`image.generate`, `video.generate`, ...). */
export interface PluginRoutingPoliciesPort {
	list(): readonly PluginRoutingPolicy[];
}

/** One media generation call attributed to a model capability in the durable usage ledger. */
export interface PluginMediaUsage {
	readonly capability: string;
	readonly count: number;
	readonly modelId: string;
	readonly providerId: string;
}

/** Records image/video generation usage without exposing the host ledger itself. */
export interface PluginMediaUsagePort {
	record(usage: PluginMediaUsage): void;
}

/**
 * Turn-context hints the host renders for the model. The host only renders hints for plugins
 * that are actually started, so a disabled media plugin can never advertise a tool the model
 * cannot call.
 */
export interface PluginMediaTurnHintsPort {
	image(): Promise<string | undefined>;
	video(): Promise<string | undefined>;
}

/** Every binding key a built-in media plugin may read from `context.dependencies`. */
export const MEDIA_GENERATION_BINDING_KEYS = [
	MEDIA_ROUTING_POLICIES_BINDING,
	MEDIA_USAGE_RECORDER_BINDING,
	MEDIA_TURN_HINTS_BINDING,
] as const;
