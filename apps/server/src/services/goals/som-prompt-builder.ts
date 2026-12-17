import { createHash } from "node:crypto";
import {
	ACTION_CRITERIA_MAX_OPTIONS,
	ActionChunkSchema,
	DecisionFastRequestSchema,
	MAX_CANDIDATE_ELEMENTS,
	MAX_TEXT_SLOTS_PER_SUBGOAL,
	rect10kCenter,
	SAFE_READONLY_SYSTEM_ACTIONS,
	type ActionChunk,
	type ActionStep,
	type CandidateElement,
	type DecisionFastRequest,
	type FastPathExitReason,
	type GroundingSource,
	type RiskTag,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import {
	computeActiveAppFocusWindowHash,
	type FastPathObservation,
} from "./fast-path-port-wiring.ts";

const DESTRUCTIVE_EN_RE = /\b(?:delete|remove|drop|erase|format|reset|uninstall|destroy)\b/iu;
const DESTRUCTIVE_ZH_RE = /(?:删除|移除|清空|格式化|卸载|销毁|注销)/u;
const FINANCIAL_EN_RE =
	/\b(?:confirm\s+payment|pay|purchase|buy|checkout|transfer|subscribe|order)\b/iu;
const FINANCIAL_ZH_RE = /(?:支付|付款|购买|下单|转账|充值|订阅)/u;
const EXTERNAL_SEND_EN_RE = /\b(?:send|publish|post|submit|merge|push|broadcast|reply)\b/iu;
const EXTERNAL_SEND_ZH_RE = /(?:发送|发布|提交|合并|推送|群发)/u;
const PRIVILEGE_EN_RE = /\b(?:enable\s+admin|allow|grant|authorize|sudo|root|trust)\b/iu;
const PRIVILEGE_ZH_RE = /(?:允许|授权|提权|信任)/u;

const SYSTEM_ACTION_DESCRIPTIONS: Readonly<Record<string, string>> = {
	"sys:escalate_planner": "Escalate to full planner when uncertain, stuck, or risky",
	"sys:key_back": "Navigate back to previous view",
	"sys:key_enter": "Press Enter key in focused control",
	"sys:key_escape": "Dismiss popup or cancel transient overlay via Escape",
	"sys:scroll_down": "Scroll viewport downward to inspect more content",
	"sys:scroll_up": "Scroll viewport upward to inspect earlier content",
	"sys:wait_500ms": "Wait 500ms for loading or animation to settle",
};

/**
 * Static bilingual (EN + ZH) risk lexicon tagger for candidate UI controls.
 * Uses word boundaries for English tokens so benign labels ("display", "dropdown", "border")
 * and AT-SPI roles ("push button") do not false-positive.
 */
export function inferSuspectRiskTags(label: string, role = ""): RiskTag[] {
	const normalizedLabel = label.trim().replace(/[_/-]+/gu, " ");
	const normalizedRole = role.trim().toLowerCase();
	const tags = new Set<RiskTag>();

	if (normalizedLabel.length > 0) {
		if (DESTRUCTIVE_EN_RE.test(normalizedLabel) || DESTRUCTIVE_ZH_RE.test(normalizedLabel)) {
			tags.add("destructive_verb");
		}
		if (FINANCIAL_EN_RE.test(normalizedLabel) || FINANCIAL_ZH_RE.test(normalizedLabel)) {
			tags.add("financial_commit");
		}
		if (EXTERNAL_SEND_EN_RE.test(normalizedLabel) || EXTERNAL_SEND_ZH_RE.test(normalizedLabel)) {
			tags.add("external_send");
		}
		if (PRIVILEGE_EN_RE.test(normalizedLabel) || PRIVILEGE_ZH_RE.test(normalizedLabel)) {
			tags.add("privilege_grant");
		}
	}
	if (normalizedRole === "default_submit" || normalizedRole === "submit_button") {
		tags.add("implicit_submit");
	}
	return [...tags];
}

export interface PreparedFastPathCandidates {
	readonly candidates: readonly CandidateElement[];
	readonly isGridMode: boolean;
	readonly truncatedCandidateCount: number;
}

export function prepareFastPathCandidates(
	rawCandidates: readonly CandidateElement[],
	groundingOrder?: readonly GroundingSource[],
	maxCandidates = MAX_CANDIDATE_ELEMENTS,
): PreparedFastPathCandidates {
	const cap = Math.max(0, Math.min(MAX_CANDIDATE_ELEMENTS, maxCandidates));
	const orderIndex = new Map<GroundingSource, number>();
	if (groundingOrder !== undefined) {
		for (let idx = 0; idx < groundingOrder.length; idx += 1) {
			const src = groundingOrder[idx];
			if (src !== undefined && !orderIndex.has(src)) orderIndex.set(src, idx);
		}
	}

	const ordered = rawCandidates
		.map((candidate, originalIndex) => ({
			candidate,
			originalIndex,
			priority: orderIndex.get(candidate.source) ?? orderIndex.size + 1,
		}))
		.toSorted((a, b) =>
			a.priority !== b.priority ? a.priority - b.priority : a.originalIndex - b.originalIndex,
		);

	const seenIds = new Set<string>();
	const seenSemanticUids = new Set<string>();
	const seenGeometryKeys = new Set<string>();
	const unique: CandidateElement[] = [];

	for (const { candidate } of ordered) {
		if (seenIds.has(candidate.id)) continue;
		const uid = candidate.semanticNodeUid?.trim();
		if (uid !== undefined && uid.length > 0 && seenSemanticUids.has(uid)) continue;
		const geomKey = `${candidate.outputId}|${candidate.role}|${candidate.label}|${candidate.bbox10k.join(",")}`;
		if (seenGeometryKeys.has(geomKey)) continue;

		seenIds.add(candidate.id);
		if (uid !== undefined && uid.length > 0) seenSemanticUids.add(uid);
		seenGeometryKeys.add(geomKey);

		unique.push({
			...candidate,
			suspectRiskTags: [
				...new Set([
					...candidate.suspectRiskTags,
					...inferSuspectRiskTags(candidate.label, candidate.role),
				]),
			].slice(0, 6),
		});
	}

	const kept = unique.slice(0, cap);
	return {
		candidates: kept,
		isGridMode: kept.length > 0 && kept.every((c) => c.source === "grid_15x10"),
		truncatedCandidateCount: Math.max(0, unique.length - kept.length),
	};
}

function formatCandidateCriterion(candidate: CandidateElement): string {
	const [cx, cy] = rect10kCenter(candidate.bbox10k);
	const role = candidate.role.trim().slice(0, 16) || "item";
	const cleanLabel = candidate.label.replace(/\s+/gu, " ").trim();
	const raw =
		cleanLabel.length > 0 ? `[${role}] ${cleanLabel} @${cx},${cy}` : `[${role}] @${cx},${cy}`;
	return raw.slice(0, 64).trim() || `[${role}]`;
}

export function resolveFocusedAppId(observation: FastPathObservation): string | undefined {
	const trimmed = (observation.activeApp?.appId ?? observation.activeApp?.packageName)?.trim();
	return trimmed !== undefined && trimmed.length > 0 ? trimmed.slice(0, 64) : undefined;
}

export interface BuildDecisionFastRequestInput {
	readonly observation: FastPathObservation;
	readonly recentStepDigests: readonly string[];
	readonly requireStage2ForKeyEnter?: boolean | undefined;
	readonly spec: SubGoalSpec;
}

export function buildDecisionFastRequest(
	input: BuildDecisionFastRequestInput,
): DecisionFastRequest {
	const { spec, observation } = input;
	const availableTextSlotKeys = Object.keys(spec.textSlots).slice(0, MAX_TEXT_SLOTS_PER_SUBGOAL);
	const focusedAppId = resolveFocusedAppId(observation);
	const requireStage2ForKeyEnter = input.requireStage2ForKeyEnter === true;
	const includeKeyEnter =
		focusedAppId !== undefined
			? spec.policy.allowImplicitSubmit || focusedAppId.length > 0
			: requireStage2ForKeyEnter;

	const systemCriteria: Record<string, string> = {
		"sys:escalate_planner": SYSTEM_ACTION_DESCRIPTIONS["sys:escalate_planner"]!,
	};
	for (const safeAction of SAFE_READONLY_SYSTEM_ACTIONS) {
		const desc = SYSTEM_ACTION_DESCRIPTIONS[safeAction];
		if (desc !== undefined) systemCriteria[safeAction] = desc;
	}
	if (includeKeyEnter) {
		systemCriteria["sys:key_enter"] = SYSTEM_ACTION_DESCRIPTIONS["sys:key_enter"]!;
	}
	for (const slotKey of availableTextSlotKeys) {
		systemCriteria[`sys:type_slot:${slotKey}`] = `Type text from slot "${slotKey}"`.slice(0, 64);
	}

	const maxCandidateBudget = Math.max(
		0,
		Math.min(
			MAX_CANDIDATE_ELEMENTS,
			ACTION_CRITERIA_MAX_OPTIONS - Object.keys(systemCriteria).length,
		),
	);
	const prepared = prepareFastPathCandidates(
		observation.candidates,
		spec.groundingOrder,
		maxCandidateBudget,
	);
	const actionCriteriaMap: Record<string, string> = { ...systemCriteria };
	for (const candidate of prepared.candidates) {
		actionCriteriaMap[candidate.id] = formatCandidateCriterion(candidate);
	}

	const somFrameBytes =
		observation.rawJpegBytes ??
		(observation.frame?.base64Data
			? new Uint8Array(Buffer.from(observation.frame.base64Data, "base64"))
			: new Uint8Array(0));
	const recentStepDigests = input.recentStepDigests
		.slice(-3)
		.map((digest) => digest.trim().slice(0, 80))
		.filter((digest) => digest.length > 0);

	return DecisionFastRequestSchema.parse({
		actionCriteriaMap,
		fence: spec.fence,
		frameSeq: observation.frameSeq,
		imageMime: observation.imageMime ?? "image/jpeg",
		isGridMode: prepared.isGridMode,
		mediaResolution: "high",
		outputId: spec.outputId,
		requireStage2ForKeyEnter,
		sharedContext: {
			availableTextSlotKeys,
			completionCriteria: spec.completionCriteria,
			...(focusedAppId === undefined ? {} : { focusedAppId }),
			objective: spec.objective,
			recentStepDigests,
			truncatedCandidateCount: prepared.truncatedCandidateCount,
		},
		somFrameBytes,
	});
}

export function checkFastObservationBlocking(
	obs: FastPathObservation,
	spec: SubGoalSpec,
): { readonly detail: string; readonly reason: FastPathExitReason } | null {
	if (obs.privacyBlockedReason !== undefined) {
		const isEnum =
			obs.privacyBlockedReason === "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED" ||
			obs.privacyBlockedReason.toUpperCase().includes("ENUM_UNAVAILABLE");
		return {
			detail: obs.privacyBlockedReason,
			reason: isEnum ? "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED" : "PRIVACY_TOPLEVEL_BLOCKED",
		};
	}
	if (
		(obs.devicePreemptSeq !== undefined && obs.devicePreemptSeq !== spec.fence.devicePreemptSeq) ||
		obs.frameUnavailableReason === "USER_PHYSICAL_PREEMPTED"
	) {
		return { detail: "device_preempt_detected", reason: "USER_PHYSICAL_PREEMPTED" };
	}
	if (
		obs.outputFrame.topologyVersion !== spec.fence.topologyVersion ||
		obs.frameUnavailableReason === "DISPLAY_TOPOLOGY_CHANGED"
	) {
		return { detail: "topology_version_changed", reason: "DISPLAY_TOPOLOGY_CHANGED" };
	}
	if (!obs.rawJpegBytes?.byteLength && !obs.frame?.base64Data) {
		return {
			detail: obs.frameUnavailableReason ?? "frame_missing",
			reason: "LOW_CONFIDENCE_ESCALATE",
		};
	}
	return null;
}

export function computeFastObservationFingerprint(obs: FastPathObservation): string {
	const hash = createHash("sha256");
	hash.update(
		`${obs.activeApp?.packageName ?? obs.activeApp?.appId ?? ""}|${obs.activeApp?.title ?? ""}|`,
	);
	if (obs.rawJpegBytes !== undefined && obs.rawJpegBytes.byteLength > 0) {
		const bytes = obs.rawJpegBytes;
		const mid = Math.floor(bytes.byteLength / 2);
		hash.update(`${bytes.byteLength}|`);
		hash.update(bytes.subarray(0, Math.min(1_024, bytes.byteLength)));
		hash.update(bytes.subarray(mid, Math.min(bytes.byteLength, mid + 2_048)));
		hash.update(bytes.subarray(Math.max(0, bytes.byteLength - 2_048)));
	} else if (obs.frame?.base64Data) {
		const b64 = obs.frame.base64Data;
		const mid = Math.floor(b64.length / 2);
		hash.update(
			`${b64.length}|${b64.slice(0, 1_024)}|${b64.slice(mid, mid + 2_048)}|${b64.slice(-2_048)}`,
		);
	}
	for (const candidate of obs.candidates.slice(0, 32)) {
		hash.update(`|${candidate.id}:${candidate.patchDhash64}`);
	}
	return hash.digest("hex").slice(0, 24);
}

export function computeFocusWindowHash(obs: FastPathObservation): string {
	const explicit = obs.focusWindowHash?.trim();
	if (explicit !== undefined && explicit.length > 0) return explicit.slice(0, 64);
	return computeActiveAppFocusWindowHash(obs.activeApp);
}

export function buildActionChunkForOption(input: {
	readonly chosenCandidate: CandidateElement | undefined;
	readonly chosenOptionId: string;
	readonly observation: FastPathObservation;
	readonly spec: SubGoalSpec;
}): { readonly chunk: ActionChunk; readonly digest: string } | null {
	const { chosenCandidate, chosenOptionId, observation, spec } = input;
	const settle: ActionStep = {
		maxWaitMs: 550,
		op: "wait_settled",
		outputId: spec.outputId,
		quietDiffRatio: 0.0025,
	};
	let steps: ActionStep[];
	let resolvedCandidates: CandidateElement[] = [];
	let resolvedTextSlots: Record<string, string> = {};
	let digest = chosenOptionId;

	if (chosenOptionId === "sys:wait_500ms") {
		steps = [
			{ maxWaitMs: 500, op: "wait_settled", outputId: spec.outputId, quietDiffRatio: 0.0025 },
		];
	} else if (chosenOptionId === "sys:scroll_down" || chosenOptionId === "sys:scroll_up") {
		const dy10k = chosenOptionId === "sys:scroll_down" ? 2_400 : -2_400;
		steps = [
			{ anchor10k: [5_000, 5_000], dx10k: 0, dy10k, op: "scroll", outputId: spec.outputId },
			settle,
		];
	} else if (
		chosenOptionId === "sys:key_enter" ||
		chosenOptionId === "sys:key_escape" ||
		chosenOptionId === "sys:key_back"
	) {
		const chord =
			chosenOptionId === "sys:key_enter"
				? "enter"
				: chosenOptionId === "sys:key_escape"
					? "escape"
					: "back";
		steps = [{ chord, op: "key", outputId: spec.outputId }, settle];
	} else if (chosenOptionId.startsWith("sys:type_slot:")) {
		const slotKey = chosenOptionId.slice("sys:type_slot:".length);
		const slotValue = spec.textSlots[slotKey];
		if (!Object.hasOwn(spec.textSlots, slotKey) || slotValue === undefined) return null;
		resolvedTextSlots = { [slotKey]: slotValue };
		steps = [
			{
				clearFirst: false,
				method: "auto",
				op: "type_slot",
				outputId: spec.outputId,
				pasteChord: "auto",
				textSlotKey: slotKey,
			},
			settle,
		];
	} else {
		if (chosenCandidate === undefined) return null;
		resolvedCandidates = [chosenCandidate];
		if (chosenCandidate.label.trim().length > 0) {
			digest = `${chosenOptionId}(${chosenCandidate.label.trim().slice(0, 28)})`;
		}
		steps = [
			{
				button: "left",
				op: "click",
				outputId: spec.outputId,
				point10k: rect10kCenter(chosenCandidate.bbox10k),
				requireCasLock: true,
				targetId: chosenCandidate.id,
			},
			settle,
		];
	}

	const chunk = ActionChunkSchema.parse({
		abortOnStagnation: true,
		expectedFocusWindowHash: computeFocusWindowHash(observation),
		fence: spec.fence,
		outputFrame: observation.outputFrame,
		referenceFrameSeq: observation.frameSeq,
		resolvedCandidates,
		resolvedTextSlots,
		steps,
	});
	return { chunk, digest };
}
