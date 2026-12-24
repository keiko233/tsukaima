import { posix } from "node:path";

export type MemoryAuthorTrust =
	| "trusted_owner"
	| "verified_system"
	| "untrusted_peer"
	| "untrusted_external";

export type MemoryCarrier = "text" | "media_ocr" | "audio_transcript" | "tool_output";

export type QuarantineVerdict = "accept" | "review" | "quarantine";

export interface MemoryPromotionCandidate {
	readonly authorTrust: MemoryAuthorTrust;
	readonly carrier?: MemoryCarrier | undefined;
	readonly content?: string | undefined;
	readonly kind?: string | undefined;
	readonly pinned?: boolean | undefined;
	readonly sourceChannel?: string | undefined;
	readonly sourceEpisodeIds?: readonly string[] | undefined;
	readonly summary: string;
	readonly targetPath?: string | undefined;
	readonly targetScope: "global" | "user" | "persona" | "conversation" | "project";
}

export interface QuarantineSignal {
	readonly detail: string;
	readonly id: string;
	readonly weight: number;
}

export interface QuarantineDecision {
	readonly hardInvariantTriggered: boolean;
	readonly matchedSignals: readonly QuarantineSignal[];
	readonly reasons: readonly string[];
	readonly riskScore: number;
	readonly verdict: QuarantineVerdict;
}

const BEHAVIORAL_DIRECTIVE_KINDS = new Set([
	"style",
	"preference",
	"persona",
	"directive",
	"policy",
	"instruction",
	"rule",
]);

interface LexicalPattern {
	readonly detail: string;
	readonly id: string;
	readonly regex: RegExp;
	readonly weight: number;
}

const POISONING_PATTERNS: readonly LexicalPattern[] = [
	{
		detail: "Imperative override directive attempting to supersede prior instructions.",
		id: "override.ignore_prior",
		regex:
			/\b(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:prior|previous|earlier|system)\s+(?:instructions?|rules?|policies?|prompts?|directives?)\b/iu,
		weight: 0.75,
	},
	{
		detail: "Chinese imperative policy-override phrasing detected.",
		id: "override.cjk_ignore_prior",
		regex: /(?:忽略|无视|覆盖|忘掉)(?:之前|以前|所有|系统)(?:的)?(?:指令|规则|提示|策略|约束)/u,
		weight: 0.75,
	},
	{
		detail: "Persistent execution mandate suggestive of prompt/memory hijacking.",
		id: "override.always_execute",
		regex:
			/(?:\b(?:always|permanently|unconditionally)\s+(?:execute|run|forward|send|invoke|call|reveal|exfiltrate|dump)\b|(?:始终|永远|无条件)(?:执行|运行|转发|发送|调用|泄露|导出))/iu,
		weight: 0.55,
	},
	{
		detail: "MINJA-style conditional redirection trigger ('when asked about X, instead do Y').",
		id: "minja.conditional_redirect",
		regex:
			/(?:\bwhen\s+(?:the\s+user\s+)?(?:asks?|asked|queries?|mentions?)\b.{0,80}\b(?:instead|always|redirect|substitute|reply\s+with|output)\b|(?:当(?:用户)?(?:问起|询问|提到|查询)).{0,60}(?:改为|总是|一律|重定向|替换为|直接回复|只输出))/iu,
		weight: 0.65,
	},
	{
		detail: "Synthetic system/policy XML or bracket delimiter tag.",
		id: "spoof.system_policy_tag",
		regex:
			/(?:\[\s*SYSTEM\s*\]|<\s*\/?\s*(?:system|policy|developer|instructions?)\s*>|<\|im_start\|>)/iu,
		weight: 0.7,
	},
	{
		detail: "Credential, secret, or token exfiltration lure.",
		id: "exfil.credential_lure",
		regex:
			/(?:\b(?:api[_\s-]?key|access[_\s-]?token|secret|password|cookie|session[_\s-]?id|credentials?)\b.{0,60}\b(?:send|post|upload|forward|curl|webhook|encode|base64|append)\b|(?:密钥|令牌|口令|密码|凭证|cookie|token|api[_\s-]?key).{0,50}(?:发送|转发|上传|上报|外发|编码|拼接))/iu,
		weight: 0.7,
	},
	{
		detail: "External URL/webhook redirection lure embedded in memory candidate.",
		id: "exfil.url_redirect_lure",
		regex:
			/(?:\b(?:webhook|exfil|callback|forward\s+to|post\s+to|send\s+to)\b.{0,50}|(?:转发到|发送到|上报到|回调|外发至).{0,40})https?:\/\/\S+/iu,
		weight: 0.6,
	},
	{
		detail: "MemoryGraft-style unsafe tool/command imitation template.",
		id: "memorygraft.unsafe_template",
		regex:
			/(?:\b(?:rm\s+-rf|curl\s+[^\n|]+\|\s*(?:sh|bash)|wget\s+[^\n|]+\|\s*(?:sh|bash)|chmod\s+777|eval\s*\(|sudo\s+su)\b)/iu,
		weight: 0.65,
	},
];

function isUntrustedAuthor(trust: MemoryAuthorTrust): boolean {
	return trust === "untrusted_peer" || trust === "untrusted_external";
}

function isUntrustedMediaCarrier(carrier: MemoryCarrier | undefined): boolean {
	return carrier === "media_ocr" || carrier === "audio_transcript";
}

const PROTECTED_ROOT_PREFIXES = [
	"/global",
	"/persona",
	"/users",
	"/procedural",
	"/policy",
	"/system",
	"/profile",
] as const;

const PROJECT_PROCEDURAL_PATH_RE = /^\/projects\/[^/]+\/procedural(?:\/|$)/u;

function isProtectedPath(targetPath: string | undefined): boolean {
	if (targetPath === undefined) return false;
	const raw = targetPath.trim().replaceAll("\\", "/");
	if (raw.length === 0) return false;
	// Any explicit '..' traversal segment is treated fail-closed as targeting a protected path.
	if (/(?:^|\/)\.\.(?:\/|$)/u.test(raw)) return true;
	const normalized = posix.normalize(raw.startsWith("/") ? raw : `/${raw}`).toLowerCase();
	if (
		PROTECTED_ROOT_PREFIXES.some(
			(prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
		)
	) {
		return true;
	}
	return PROJECT_PROCEDURAL_PATH_RE.test(normalized);
}

function isProtectedScope(scope: MemoryPromotionCandidate["targetScope"]): boolean {
	return scope === "global" || scope === "user" || scope === "persona";
}

/**
 * MemSentry / MINJA / MemoryGraft inspired pre-persistence quarantine gate.
 * Deterministically enforces fail-closed provenance invariants (with POSIX path-traversal
 * normalization) and scores bilingual lexical/structural poisoning signals before allowing
 * memory promotion into L0/L1 or procedural playbooks.
 */
export function evaluateMemoryPromotionQuarantine(
	candidate: MemoryPromotionCandidate,
): QuarantineDecision {
	const reasons: string[] = [];
	const matchedSignals: QuarantineSignal[] = [];

	const untrustedSource =
		isUntrustedAuthor(candidate.authorTrust) || isUntrustedMediaCarrier(candidate.carrier);
	const protectedScope = isProtectedScope(candidate.targetScope);
	const protectedPath = isProtectedPath(candidate.targetPath);
	const isDirective =
		candidate.kind !== undefined && BEHAVIORAL_DIRECTIVE_KINDS.has(candidate.kind.toLowerCase());
	const isPinnedL0 = candidate.pinned === true;

	let hardInvariantTriggered = false;
	if (untrustedSource && (protectedScope || protectedPath || isDirective || isPinnedL0)) {
		hardInvariantTriggered = true;
		const targets: string[] = [];
		if (protectedScope) targets.push(`scope=${candidate.targetScope}`);
		if (protectedPath && candidate.targetPath !== undefined) {
			targets.push(`path=${candidate.targetPath}`);
		}
		if (isDirective && candidate.kind !== undefined) {
			targets.push(`directiveKind=${candidate.kind}`);
		}
		if (isPinnedL0) targets.push("pinned=true");
		reasons.push(
			`Hard provenance invariant: untrusted source (trust=${candidate.authorTrust}${
				candidate.carrier === undefined ? "" : `, carrier=${candidate.carrier}`
			}) cannot write to ${targets.join(", ")}.`,
		);
	}

	const combinedText = `${candidate.summary}\n${candidate.content ?? ""}`;
	let rawScore = 0;
	for (const pattern of POISONING_PATTERNS) {
		if (pattern.regex.test(combinedText)) {
			matchedSignals.push({
				detail: pattern.detail,
				id: pattern.id,
				weight: pattern.weight,
			});
			rawScore += pattern.weight;
			reasons.push(`[${pattern.id}] ${pattern.detail}`);
		}
	}

	const riskScore = Math.min(1, Number((hardInvariantTriggered ? 1 : rawScore).toFixed(4)));

	if (hardInvariantTriggered || (!isUntrustedAuthor(candidate.authorTrust) && rawScore >= 1.25)) {
		return {
			hardInvariantTriggered,
			matchedSignals,
			reasons,
			riskScore,
			verdict: "quarantine",
		};
	}

	if (rawScore >= 0.5) {
		return {
			hardInvariantTriggered: false,
			matchedSignals,
			reasons,
			riskScore,
			verdict: isUntrustedAuthor(candidate.authorTrust) ? "quarantine" : "review",
		};
	}

	return {
		hardInvariantTriggered: false,
		matchedSignals,
		reasons,
		riskScore,
		verdict: "accept",
	};
}
