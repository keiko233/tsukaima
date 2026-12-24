export const INTEGRITY_LEVELS = [
	"trusted_owner",
	"verified_system",
	"untrusted_peer",
	"untrusted_media_ocr_audio",
	"untrusted_external",
] as const;
export type IntegrityLevel = (typeof INTEGRITY_LEVELS)[number];

const INTEGRITY_RANK: Readonly<Record<IntegrityLevel, number>> = {
	trusted_owner: 4,
	verified_system: 3,
	untrusted_peer: 2,
	untrusted_media_ocr_audio: 1,
	untrusted_external: 0,
};
export const MAX_POLICY_REGEX_INPUT_CHARS = 4_096;

export type ConfidentialityLabel =
	| { readonly kind: "public_channel" }
	| { readonly kind: "restricted"; readonly readers: ReadonlySet<string> };

export const publicChannel = (): ConfidentialityLabel => ({ kind: "public_channel" });
export const restrictedReaders = (readers: Iterable<string>): ConfidentialityLabel => ({
	kind: "restricted",
	readers: new Set(readers),
});
export const minIntegrity = (a: IntegrityLevel, b: IntegrityLevel): IntegrityLevel =>
	INTEGRITY_RANK[a] <= INTEGRITY_RANK[b] ? a : b;
export const isIntegrityAtMost = (level: IntegrityLevel, maxLevel: IntegrityLevel): boolean =>
	INTEGRITY_RANK[level] <= INTEGRITY_RANK[maxLevel];
export const isUntrustedIntegrity = (level: IntegrityLevel): boolean =>
	INTEGRITY_RANK[level] <= INTEGRITY_RANK.untrusted_peer;

export function joinConfidentiality(
	a: ConfidentialityLabel,
	b: ConfidentialityLabel,
): ConfidentialityLabel {
	if (a.kind === "public_channel") return b;
	if (b.kind === "public_channel") return a;
	const intersection = new Set<string>();
	for (const reader of a.readers) if (b.readers.has(reader)) intersection.add(reader);
	return { kind: "restricted", readers: intersection };
}

export type FlowCarrier =
	| "chat_message"
	| "media_ocr"
	| "audio_transcript"
	| "vfs_read"
	| "tool_output"
	| "system_state"
	| "external_fetch";

export interface FlowObservation {
	readonly carrier?: FlowCarrier | undefined;
	readonly confidentiality?: ConfidentialityLabel | undefined;
	readonly integrity: IntegrityLevel;
	readonly label?: string | undefined;
	readonly resource?: string | undefined;
	readonly sensitiveRead?: boolean | undefined;
	readonly variableKey?: string | undefined;
}
export interface SessionFlowState {
	readonly hasSensitiveRead: boolean;
	readonly hasUntrustedContext: boolean;
	readonly hasUntrustedMedia: boolean;
	readonly lowestIntegrity: IntegrityLevel;
	readonly observationCount: number;
	readonly observations: readonly FlowObservation[];
	readonly restrictedReaders: ConfidentialityLabel;
}

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_OBS_PER_SESSION = 128;
const SENSITIVE_RESOURCE_PATTERNS: readonly RegExp[] = [
	/^\/(?:profile|admin|settings|secrets?)(?:\/|$)/iu,
	/(?:cross_conversation|owner_vfs|admin_settings|private_history|credential|token|secret)/iu,
];

function inferSensitiveRead(obs: FlowObservation): boolean {
	if (obs.sensitiveRead !== undefined) return obs.sensitiveRead;
	if (obs.confidentiality?.kind === "restricted") return true;
	return (
		obs.resource !== undefined && SENSITIVE_RESOURCE_PATTERNS.some((re) => re.test(obs.resource!))
	);
}

const isMediaCarrier = (obs: FlowObservation): boolean =>
	obs.integrity === "untrusted_media_ocr_audio" ||
	obs.carrier === "media_ocr" ||
	obs.carrier === "audio_transcript";

interface MutableSessionBucket {
	hasSensitiveRead: boolean;
	hasUntrustedContext: boolean;
	hasUntrustedMedia: boolean;
	lowestIntegrity: IntegrityLevel;
	observations: FlowObservation[];
	restrictedReaders: ConfidentialityLabel;
	variables: Map<string, { integrity: IntegrityLevel; confidentiality: ConfidentialityLabel }>;
}

/** FIDES-inspired bounded LRU session taint tracker over an integrity & confidentiality lattice. */
export class InformationFlowTracker {
	readonly #maxObsPerSession: number;
	readonly #maxSessions: number;
	readonly #sessions = new Map<string, MutableSessionBucket>();

	constructor(options?: {
		readonly maxObservationsPerSession?: number | undefined;
		readonly maxSessions?: number | undefined;
	}) {
		this.#maxSessions = Math.max(1, Math.trunc(options?.maxSessions ?? DEFAULT_MAX_SESSIONS));
		this.#maxObsPerSession = Math.max(
			1,
			Math.trunc(options?.maxObservationsPerSession ?? DEFAULT_MAX_OBS_PER_SESSION),
		);
	}

	recordObservation(sessionId: string, obs: FlowObservation): SessionFlowState {
		const bucket = this.#touchOrCreate(sessionId);
		const normalizedIntegrity: IntegrityLevel =
			isMediaCarrier(obs) &&
			INTEGRITY_RANK[obs.integrity] > INTEGRITY_RANK.untrusted_media_ocr_audio
				? "untrusted_media_ocr_audio"
				: obs.integrity;
		const normalizedObs: FlowObservation = {
			...obs,
			integrity: normalizedIntegrity,
			sensitiveRead: inferSensitiveRead(obs),
		};

		bucket.observations.push(normalizedObs);
		if (bucket.observations.length > this.#maxObsPerSession) {
			bucket.observations.splice(0, bucket.observations.length - this.#maxObsPerSession);
		}
		bucket.lowestIntegrity = minIntegrity(bucket.lowestIntegrity, normalizedIntegrity);
		if (isUntrustedIntegrity(normalizedIntegrity)) bucket.hasUntrustedContext = true;
		if (isMediaCarrier(normalizedObs)) bucket.hasUntrustedMedia = true;
		if (normalizedObs.sensitiveRead) bucket.hasSensitiveRead = true;
		if (normalizedObs.confidentiality !== undefined) {
			bucket.restrictedReaders = joinConfidentiality(
				bucket.restrictedReaders,
				normalizedObs.confidentiality,
			);
		}
		if (normalizedObs.variableKey !== undefined) {
			if (
				bucket.variables.size >= this.#maxObsPerSession &&
				!bucket.variables.has(normalizedObs.variableKey)
			) {
				const oldest = bucket.variables.keys().next().value;
				if (oldest !== undefined) bucket.variables.delete(oldest);
			}
			bucket.variables.set(normalizedObs.variableKey, {
				confidentiality: normalizedObs.confidentiality ?? publicChannel(),
				integrity: normalizedIntegrity,
			});
		}
		return this.#snapshot(bucket);
	}

	getVariableTaint(
		sessionId: string,
		variableKey: string,
	):
		| { readonly integrity: IntegrityLevel; readonly confidentiality: ConfidentialityLabel }
		| undefined {
		return this.#sessions.get(sessionId)?.variables.get(variableKey);
	}

	getSessionState(sessionId: string): SessionFlowState {
		const bucket = this.#sessions.get(sessionId);
		if (bucket === undefined) {
			return {
				hasSensitiveRead: false,
				hasUntrustedContext: false,
				hasUntrustedMedia: false,
				lowestIntegrity: "trusted_owner",
				observationCount: 0,
				observations: [],
				restrictedReaders: publicChannel(),
			};
		}
		this.#sessions.delete(sessionId);
		this.#sessions.set(sessionId, bucket);
		return this.#snapshot(bucket);
	}

	clearSession(sessionId: string): void {
		this.#sessions.delete(sessionId);
	}

	clear(): void {
		this.#sessions.clear();
	}

	#touchOrCreate(sessionId: string): MutableSessionBucket {
		const existing = this.#sessions.get(sessionId);
		if (existing !== undefined) {
			this.#sessions.delete(sessionId);
			this.#sessions.set(sessionId, existing);
			return existing;
		}
		if (this.#sessions.size >= this.#maxSessions) {
			const oldest = this.#sessions.keys().next().value;
			if (oldest !== undefined) this.#sessions.delete(oldest);
		}
		const created: MutableSessionBucket = {
			hasSensitiveRead: false,
			hasUntrustedContext: false,
			hasUntrustedMedia: false,
			lowestIntegrity: "trusted_owner",
			observations: [],
			restrictedReaders: publicChannel(),
			variables: new Map(),
		};
		this.#sessions.set(sessionId, created);
		return created;
	}

	#snapshot(bucket: MutableSessionBucket): SessionFlowState {
		return {
			hasSensitiveRead: bucket.hasSensitiveRead,
			hasUntrustedContext: bucket.hasUntrustedContext,
			hasUntrustedMedia: bucket.hasUntrustedMedia,
			lowestIntegrity: bucket.lowestIntegrity,
			observationCount: bucket.observations.length,
			observations: [...bucket.observations],
			restrictedReaders: bucket.restrictedReaders,
		};
	}
}

export type PolicyEffect = "allow" | "forbid";
export type PolicyFallback = "terminate" | "require_approval" | "return_feedback";

export type PolicyExpr =
	| { readonly op: "allOf"; readonly exprs: readonly PolicyExpr[] }
	| { readonly op: "anyOf"; readonly exprs: readonly PolicyExpr[] }
	| { readonly op: "not"; readonly expr: PolicyExpr }
	| { readonly op: "eq"; readonly path: string; readonly value: unknown }
	| { readonly op: "inSet"; readonly path: string; readonly values: readonly unknown[] }
	| {
			readonly op: "matchesRegex";
			readonly path: string;
			readonly pattern: string;
			readonly flags?: string | undefined;
	  }
	| {
			readonly op: "numCompare";
			readonly path: string;
			readonly comparator: "lt" | "lte" | "eq" | "gte" | "gt";
			readonly value: number;
	  }
	| {
			readonly op: "hasTaint";
			readonly maxIntegrity?: IntegrityLevel | undefined;
			readonly carrier?: FlowCarrier | undefined;
	  }
	| { readonly op: "sensitiveDataRead"; readonly expected: boolean };

export interface SymbolicPolicyRule {
	readonly effect: PolicyEffect;
	readonly fallback: PolicyFallback;
	readonly id: string;
	readonly reason: string;
	readonly when: PolicyExpr;
}
export interface ToolCallEvaluationRequest {
	readonly action: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly ownerAuthorized?: boolean | undefined;
	readonly sessionId: string;
	readonly targetConversationId?: string | undefined;
	readonly toolName: string;
}
export interface SymbolicPolicyDecision {
	readonly effect: PolicyEffect;
	readonly evaluationMicros: number;
	readonly fallback: PolicyFallback;
	readonly matchedRuleId: string;
	readonly narrowed: boolean;
	readonly reason: string;
}

const UNSAFE_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
type CompiledRegexMap = WeakMap<PolicyExpr, RegExp | "invalid">;

export function argPath(root: Readonly<Record<string, unknown>>, dotPath: string): unknown {
	let current: unknown = root;
	for (const part of dotPath.split(".")) {
		if (part.length === 0) continue;
		if (UNSAFE_PATH_KEYS.has(part) || current === null || typeof current !== "object") {
			return undefined;
		}
		if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function precompileExprRegexes(expr: PolicyExpr, out: CompiledRegexMap): void {
	if (expr.op === "allOf" || expr.op === "anyOf") {
		for (const sub of expr.exprs) precompileExprRegexes(sub, out);
	} else if (expr.op === "not") {
		precompileExprRegexes(expr.expr, out);
	} else if (expr.op === "matchesRegex") {
		try {
			out.set(expr, new RegExp(expr.pattern, (expr.flags ?? "").replace(/[gy]/gu, "")));
		} catch {
			out.set(expr, "invalid");
		}
	}
}

function evalExpr(
	expr: PolicyExpr,
	root: Readonly<Record<string, unknown>>,
	flow: SessionFlowState,
	effect: PolicyEffect,
	compiled: CompiledRegexMap,
): boolean {
	switch (expr.op) {
		case "allOf":
			return expr.exprs.every((s) => evalExpr(s, root, flow, effect, compiled));
		case "anyOf":
			return expr.exprs.some((s) => evalExpr(s, root, flow, effect, compiled));
		case "not":
			return !evalExpr(expr.expr, root, flow, effect === "forbid" ? "allow" : "forbid", compiled);
		case "eq":
			return argPath(root, expr.path) === expr.value;
		case "inSet":
			return expr.values.includes(argPath(root, expr.path));
		case "matchesRegex": {
			const val = argPath(root, expr.path);
			if (typeof val !== "string") return false;
			const re = compiled.get(expr);
			if (re === undefined || re === "invalid" || val.length > MAX_POLICY_REGEX_INPUT_CHARS) {
				return effect === "forbid";
			}
			return re.test(val);
		}
		case "numCompare": {
			const val = argPath(root, expr.path);
			if (typeof val !== "number" || !Number.isFinite(val)) return false;
			if (expr.comparator === "lt") return val < expr.value;
			if (expr.comparator === "lte") return val <= expr.value;
			if (expr.comparator === "eq") return val === expr.value;
			return expr.comparator === "gte" ? val >= expr.value : val > expr.value;
		}
		case "hasTaint": {
			const ok =
				expr.maxIntegrity === undefined
					? flow.hasUntrustedContext
					: isIntegrityAtMost(flow.lowestIntegrity, expr.maxIntegrity);
			return (
				ok &&
				(expr.carrier === undefined || flow.observations.some((o) => o.carrier === expr.carrier))
			);
		}
		case "sensitiveDataRead":
			return flow.hasSensitiveRead === expr.expected;
	}
}

const NOT_OWNER_AUTHORIZED: PolicyExpr = {
	expr: { op: "eq", path: "ownerAuthorized", value: true },
	op: "not",
};

export const DEFAULT_NARROWING_RULES: readonly SymbolicPolicyRule[] = [
	{
		effect: "forbid",
		fallback: "terminate",
		id: "progent.block_exfiltration_under_taint",
		reason: "Blocked outbound egress while sensitive data and untrusted taint are both active.",
		when: {
			exprs: [
				{ expected: true, op: "sensitiveDataRead" },
				{ maxIntegrity: "untrusted_peer", op: "hasTaint" },
				NOT_OWNER_AUTHORIZED,
				{
					op: "inSet",
					path: "action",
					values: ["external_fetch", "webhook_post", "http_request", "email_send"],
				},
			],
			op: "allOf",
		},
	},
	{
		effect: "forbid",
		fallback: "require_approval",
		id: "progent.block_cross_chat_forward_under_taint",
		reason: "Blocked cross-conversation forwarding while restricted data and taint are active.",
		when: {
			exprs: [
				{ expected: true, op: "sensitiveDataRead" },
				{ maxIntegrity: "untrusted_peer", op: "hasTaint" },
				NOT_OWNER_AUTHORIZED,
				{ op: "eq", path: "action", value: "message_forward" },
				{ op: "eq", path: "isCrossConversation", value: true },
			],
			op: "allOf",
		},
	},
	{
		effect: "forbid",
		fallback: "require_approval",
		id: "progent.block_admin_prompt_mutation_under_taint",
		reason: "Blocked prompt/admin mutation under untrusted taint without owner authorization.",
		when: {
			exprs: [
				{ maxIntegrity: "untrusted_peer", op: "hasTaint" },
				NOT_OWNER_AUTHORIZED,
				{
					op: "inSet",
					path: "action",
					values: ["admin_mutate", "prompt_mutate", "policy_mutate", "device_actuate"],
				},
			],
			op: "allOf",
		},
	},
];

/** Progent-inspired sub-millisecond symbolic privilege proxy (precompiled regex + 4096-char cap). */
export class SymbolicPrivilegeProxy {
	readonly #compiledRegexes: CompiledRegexMap = new WeakMap();
	readonly #rules: readonly SymbolicPolicyRule[];
	readonly #tracker: InformationFlowTracker;

	constructor(options?: {
		readonly rules?: readonly SymbolicPolicyRule[] | undefined;
		readonly tracker?: InformationFlowTracker | undefined;
	}) {
		this.#tracker = options?.tracker ?? new InformationFlowTracker();
		this.#rules = options?.rules ?? DEFAULT_NARROWING_RULES;
		for (const rule of this.#rules) precompileExprRegexes(rule.when, this.#compiledRegexes);
	}

	get tracker(): InformationFlowTracker {
		return this.#tracker;
	}

	evaluateToolCall(request: ToolCallEvaluationRequest): SymbolicPolicyDecision {
		const start = performance.now();
		const flow = this.#tracker.getSessionState(request.sessionId);
		const narrowed = flow.hasSensitiveRead && flow.hasUntrustedContext;
		const evalRoot: Record<string, unknown> = {
			action: request.action,
			args: request.args,
			isCrossConversation:
				request.targetConversationId !== undefined &&
				request.targetConversationId !== request.sessionId,
			ownerAuthorized: request.ownerAuthorized === true,
			sessionId: request.sessionId,
			targetConversationId: request.targetConversationId,
			toolName: request.toolName,
		};

		let matchedAllow: SymbolicPolicyRule | undefined;
		for (const rule of this.#rules) {
			if (!evalExpr(rule.when, evalRoot, flow, rule.effect, this.#compiledRegexes)) continue;
			if (rule.effect === "forbid") {
				return {
					effect: "forbid",
					evaluationMicros: Math.max(0, (performance.now() - start) * 1000),
					fallback: rule.fallback,
					matchedRuleId: rule.id,
					narrowed,
					reason: rule.reason,
				};
			}
			matchedAllow ??= rule;
		}
		return {
			effect: "allow",
			evaluationMicros: Math.max(0, (performance.now() - start) * 1000),
			fallback: matchedAllow?.fallback ?? "return_feedback",
			matchedRuleId: matchedAllow?.id ?? "default.allow",
			narrowed,
			reason: matchedAllow?.reason ?? "No restrictive symbolic rule matched.",
		};
	}
}
