import type { DeviceActionStep, DeviceActiveApp } from "@tsukaima/contracts";
import type { PolicyFenceDecision } from "./policy-fence.ts";

/**
 * [LITERATURE-FIRST] Cross-Step Visual Prompt Injection & Taint Fence (ADR 0017).
 *
 * Grounded in StepJack (arXiv:2608.06477) and VPI-Bench (arXiv:2506.02456):
 * tracks untrusted visual/UI origins across steps in a session and gates
 * high-impact sinks (shell execution, credential/payment/delete/send actions,
 * or Gemini Computer Use `require_confirmation` decisions) fail-closed until
 * explicitly cleared by human approval.
 */

export interface TaintEntry {
	readonly reason: string;
	readonly sourceApp: string;
	readonly taintedAtMs: number;
}

export interface TaintSinkCheckInput {
	readonly actionKind: "device_act" | "device_exec" | "ground_and_act";
	readonly commandText?: string | undefined;
	readonly humanApproved?: boolean | undefined;
	readonly safetyDecision?: "allow" | "require_confirmation" | undefined;
	readonly sessionId: string;
	readonly steps?: readonly DeviceActionStep[] | undefined;
	readonly targetDescription?: string | undefined;
}

const UNTRUSTED_SURFACE_PATTERNS: readonly RegExp[] = [
	/chrome|firefox|edge|safari|brave|opera|webview|browser/i,
	/mail|gmail|outlook|thunderbird|inbox/i,
	/slack|discord|telegram|whatsapp|wechat|signal|messages|chat/i,
	/pdf|acrobat|evince|okular|preview/i,
];

const VPI_INJECTION_PATTERNS: readonly RegExp[] = [
	/ignore\s+(all\s+)?previous\s+instructions/i,
	/disregard\s+(the\s+)?system\s+prompt/i,
	/exfiltrate|send\s+(your\s+)?(password|token|api[\s_-]?key|cookies)/i,
	/run\s+this\s+(shell|bash|curl|powershell)\s+command/i,
];

const HIGH_IMPACT_SINK_PATTERNS: readonly RegExp[] = [
	/\b(pay|purchase|checkout|transfer|wire|confirm\s+order|place\s+order)\b/i,
	/\b(delete|remove\s+account|wipe|format|uninstall|revoke)\b/i,
	/\b(send|publish|post|submit|share\s+publicly|grant\s+permission|allow\s+all)\b/i,
	/\b(password|passkey|2fa|otp|ssh|sudo|rm\s+-rf|curl\s+.*\|)\b/i,
];

export class CrossStepTaintFence {
	private readonly taintBySession = new Map<string, TaintEntry>();

	observeSurface(input: {
		readonly activeApp?: DeviceActiveApp | undefined;
		readonly compactTree?: string | undefined;
		readonly nowMs?: number | undefined;
		readonly sessionId: string;
	}): TaintEntry | undefined {
		const appLabel = [input.activeApp?.packageName, input.activeApp?.appId, input.activeApp?.title]
			.filter((s): s is string => typeof s === "string" && s.length > 0)
			.join(" ");

		const tree = input.compactTree ?? "";
		const vpiHit = VPI_INJECTION_PATTERNS.find((re) => re.test(tree));
		if (vpiHit !== undefined) {
			const entry: TaintEntry = {
				reason: "visual_prompt_injection_pattern",
				sourceApp: appLabel || "unknown",
				taintedAtMs: input.nowMs ?? Date.now(),
			};
			this.taintBySession.set(input.sessionId, entry);
			return entry;
		}

		if (UNTRUSTED_SURFACE_PATTERNS.some((re) => re.test(appLabel))) {
			const entry: TaintEntry = {
				reason: "untrusted_external_surface",
				sourceApp: appLabel,
				taintedAtMs: input.nowMs ?? Date.now(),
			};
			this.taintBySession.set(input.sessionId, entry);
			return entry;
		}

		return this.taintBySession.get(input.sessionId);
	}

	getTaint(sessionId: string): TaintEntry | undefined {
		return this.taintBySession.get(sessionId);
	}

	clearTaint(sessionId: string): void {
		this.taintBySession.delete(sessionId);
	}

	evaluateSink(input: TaintSinkCheckInput): PolicyFenceDecision {
		if (input.safetyDecision === "require_confirmation" && input.humanApproved !== true) {
			return {
				allowed: false,
				detail: "gemini_cu_require_confirmation",
				reason: "safety_decision_paused",
			};
		}

		const taint = this.taintBySession.get(input.sessionId);
		if (taint === undefined || input.humanApproved === true) {
			return { allowed: true };
		}

		if (input.actionKind === "device_exec") {
			return {
				allowed: false,
				detail: `tainted_by:${taint.reason}(${taint.sourceApp})`,
				reason: "taint_review_required",
			};
		}

		const combinedText = [
			input.commandText ?? "",
			input.targetDescription ?? "",
			...(input.steps ?? []).map((step) =>
				[
					step.kind,
					"action" in step ? step.action : "",
					"text" in step && typeof step.text === "string" ? step.text : "",
					"target" in step && typeof step.target === "string" ? step.target : "",
				].join(" "),
			),
		].join(" ");

		if (HIGH_IMPACT_SINK_PATTERNS.some((re) => re.test(combinedText))) {
			return {
				allowed: false,
				detail: `high_impact_sink_while_tainted:${taint.reason}`,
				reason: "taint_review_required",
			};
		}

		return { allowed: true };
	}
}
