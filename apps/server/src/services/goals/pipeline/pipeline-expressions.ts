import {
	GOAL_PIPELINE_MAX_OUTPUT_BYTES,
	type GoalPipelineCondition,
	type GoalPipelinePathMapping,
} from "@tsukaima/contracts";

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const SINGLE_PLACEHOLDER = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/u;
const INLINE_PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/gu;

const APPROVAL_POSITIVE = new Set([
	"approve",
	"approved",
	"yes",
	"y",
	"ok",
	"okay",
	"confirm",
	"confirmed",
	"continue",
	"proceed",
	"go",
	"lgtm",
	"通过",
	"同意",
	"确认",
	"继续",
	"可以",
	"行",
	"好",
	"好的",
]);

const APPROVAL_NEGATIVE = new Set([
	"reject",
	"rejected",
	"no",
	"n",
	"cancel",
	"cancelled",
	"canceled",
	"deny",
	"denied",
	"stop",
	"abort",
	"redo",
	"拒绝",
	"不同意",
	"取消",
	"不行",
	"重做",
	"不要",
	"停",
	"停止",
]);

export type PipelineScope = {
	readonly inputs: Readonly<Record<string, unknown>>;
	readonly steps: Readonly<Record<string, { readonly output?: unknown }>>;
	readonly vars: Readonly<Record<string, unknown>>;
};

export function getPipelinePath(root: unknown, rawPath: string): unknown {
	const trimmed = rawPath.trim().replace(/^\$\./u, "");
	if (trimmed.length === 0) return undefined;
	const parts = trimmed.split(".");
	let current: unknown = root;
	for (const part of parts) {
		if (part.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(part)) return undefined;
		if (current === null || current === undefined) return undefined;
		if (Array.isArray(current)) {
			const idx = Number.parseInt(part, 10);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else if (typeof current === "object") {
			current = (current as Record<string, unknown>)[part];
		} else {
			return undefined;
		}
	}
	return current;
}

export function renderPipelineTemplate(value: unknown, scope: PipelineScope): unknown {
	if (typeof value === "string") {
		const whole = SINGLE_PLACEHOLDER.exec(value);
		if (whole !== null) {
			return getPipelinePath(scope, whole[1]!);
		}
		return value.replace(INLINE_PLACEHOLDER, (_match, expr: string) => {
			const resolved = getPipelinePath(scope, expr);
			if (resolved === undefined || resolved === null) return "";
			if (typeof resolved === "string") return resolved;
			if (typeof resolved === "number" || typeof resolved === "boolean") return String(resolved);
			return JSON.stringify(resolved);
		});
	}
	if (Array.isArray(value)) {
		return value.map((item) => renderPipelineTemplate(item, scope));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (FORBIDDEN_PATH_SEGMENTS.has(k)) continue;
			out[k] = renderPipelineTemplate(v, scope);
		}
		return out;
	}
	return value;
}

export function mapPipelinePathPrefix(
	value: string,
	mappings: readonly GoalPipelinePathMapping[],
	options?: {
		readonly direction?: "forward" | "reverse" | undefined;
		readonly mappingName?: string | undefined;
	},
): string {
	const direction = options?.direction ?? "forward";
	const mappingName = options?.mappingName;
	const candidates =
		mappingName === undefined ? mappings : mappings.filter((m) => m.name === mappingName);
	for (const mapping of candidates) {
		const src = direction === "forward" ? mapping.from : mapping.to;
		const dst = direction === "forward" ? mapping.to : mapping.from;
		if (value === src) return dst;
		if (value.startsWith(src)) {
			return `${dst}${value.slice(src.length)}`;
		}
	}
	return value;
}

export function evaluatePipelineCondition(
	condition: GoalPipelineCondition,
	scope: unknown,
): boolean {
	const actual = getPipelinePath(scope, condition.path);
	if (condition.exists !== undefined) {
		const exists = actual !== undefined && actual !== null;
		if (exists !== condition.exists) return false;
	}
	if (condition.truthy !== undefined) {
		if (Boolean(actual) !== condition.truthy) return false;
	}
	if ("equals" in condition && condition.equals !== undefined) {
		if (!Object.is(actual, condition.equals)) return false;
	}
	if ("notEquals" in condition && condition.notEquals !== undefined) {
		if (Object.is(actual, condition.notEquals)) return false;
	}
	if (condition.in !== undefined) {
		if (!condition.in.some((item) => Object.is(actual, item))) return false;
	}
	if (condition.gt !== undefined) {
		if (typeof actual !== "number" || !Number.isFinite(actual) || !(actual > condition.gt)) {
			return false;
		}
	}
	if (condition.lt !== undefined) {
		if (typeof actual !== "number" || !Number.isFinite(actual) || !(actual < condition.lt)) {
			return false;
		}
	}
	return true;
}

export function parseApprovalDecision(message: string): {
	readonly decision: "approved" | "rejected" | "unclear";
	readonly feedback: string;
} {
	// Strip the "[steer] " / "[follow_up] " prefix added by GoalService.sendToGoal.
	const stripped = message.replace(/^\[(?:steer|follow_up|update_objective)\]\s*/u, "").trim();
	if (stripped.length === 0) return { decision: "unclear", feedback: "" };

	if (stripped.startsWith("{")) {
		try {
			const parsed = JSON.parse(stripped) as Record<string, unknown>;
			if (typeof parsed.approved === "boolean") {
				return {
					decision: parsed.approved ? "approved" : "rejected",
					feedback: typeof parsed.feedback === "string" ? parsed.feedback.trim() : stripped,
				};
			}
		} catch {
			// Fall through to token matching.
		}
	}

	const normalized = stripped.toLowerCase();
	const firstToken = normalized.split(/[\s,，。.!！:：;；]+/u)[0] ?? "";
	if (APPROVAL_POSITIVE.has(normalized) || APPROVAL_POSITIVE.has(firstToken)) {
		return { decision: "approved", feedback: stripped };
	}
	if (APPROVAL_NEGATIVE.has(normalized) || APPROVAL_NEGATIVE.has(firstToken)) {
		return { decision: "rejected", feedback: stripped };
	}
	return { decision: "unclear", feedback: stripped };
}

export function boundPipelineOutput(output: unknown): unknown {
	if (output === undefined) return undefined;
	try {
		const encoded = JSON.stringify(output);
		if (new TextEncoder().encode(encoded).byteLength <= GOAL_PIPELINE_MAX_OUTPUT_BYTES) {
			return JSON.parse(encoded) as unknown;
		}
		return {
			preview: encoded.slice(0, 1_024),
			truncated: true,
		};
	} catch {
		return String(output).slice(0, 1_024);
	}
}

export function extractPipelineJsonReply(text: string): unknown {
	const trimmed = text.trim();
	const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
	const body = fenced !== null ? fenced[1]! : trimmed;
	return JSON.parse(body) as unknown;
}
