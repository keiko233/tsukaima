import { describe, expect, mock, test } from "bun:test";
import type { RealtimePendingApproval } from "@tsukaima/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import {
	REALTIME_COPILOT_APPROVAL_ARM_DELAY_MS,
	REALTIME_COPILOT_APPROVAL_TTL_MS,
	REALTIME_COPILOT_BEACON_STOP_PATH,
	buildRealtimeBeaconBody,
	buildRealtimeBeaconRequest,
	createRealtimeApprovalArmState,
	evaluateRealtimeApprovalControl,
	parseRealtimeCaptionEvent,
	parseRealtimeZoomHint,
	realtimeApprovalDeadlineDelays,
	reconcileRealtimeApprovalArmState,
	sendRealtimeBeacon,
} from "./realtime-copilot-logic";

const BASE_MS = 1_700_000_000_000;
const SYNTHETIC_SESSION_ID = "rtc_0123456789abcdef01234567";
const SYNTHETIC_TEARDOWN_TOKEN = "a1".repeat(32);

function approval(
	approvalId: string,
	expiresAtMs = BASE_MS + REALTIME_COPILOT_APPROVAL_TTL_MS,
): RealtimePendingApproval {
	return {
		approvalId,
		call: {
			arguments: { action: "start", objective: "Synthetic demo objective" },
			toolName: "realtime_goal_control",
		},
		expiresAt: new Date(expiresAtMs).toISOString(),
	};
}

mock.module("@/paraglide/messages", () => ({
	m: {
		realtime_copilot_approval_arming: () => "Preparing approval…",
		realtime_copilot_approval_expired: () => "Approval expired",
		realtime_copilot_approval_hint: () => "Review before allowing the co-pilot to act.",
		realtime_copilot_approval_resolving: () => "Resolving…",
		realtime_copilot_approval_title: () => "Action needs approval",
		realtime_copilot_approve: () => "Approve",
		realtime_copilot_deny: () => "Deny",
	},
}));

const { RealtimeApprovalPill } = await import("./realtime-approval-pill");

function buttonMarkup(html: string, label: string): string {
	const match = html.match(new RegExp(`<button[^>]*>${label}</button>`, "u"));
	if (match === null) throw new Error(`Button not found in markup: ${label}`);
	return match[0];
}

function expectDisabledAttribute(markup: string, disabled: boolean): void {
	expect(/\sdisabled(?:=""|\s|>)/u.test(markup)).toBe(disabled);
}

describe("realtime approval arm guard and expiry", () => {
	test("keeps Approve disabled for the first 400 ms, then arms", () => {
		const arm = createRealtimeApprovalArmState(approval("approval-1"), BASE_MS);
		expect(arm.armedAtMs).toBe(BASE_MS + REALTIME_COPILOT_APPROVAL_ARM_DELAY_MS);
		expect(arm.expiresAtMs).toBe(BASE_MS + REALTIME_COPILOT_APPROVAL_TTL_MS);

		const atMount = evaluateRealtimeApprovalControl(arm, BASE_MS);
		expect(atMount.approveDisabled).toBe(true);
		expect(atMount.arming).toBe(true);
		expect(atMount.ready).toBe(false);
		expect(atMount.denyDisabled).toBe(false);

		const justBefore = evaluateRealtimeApprovalControl(arm, BASE_MS + 399);
		expect(justBefore.approveDisabled).toBe(true);
		expect(justBefore.arming).toBe(true);

		const armed = evaluateRealtimeApprovalControl(arm, BASE_MS + 400);
		expect(armed.approveDisabled).toBe(false);
		expect(armed.arming).toBe(false);
		expect(armed.ready).toBe(true);
		expect(armed.denyDisabled).toBe(false);
	});

	test("re-arms for each new approval but not for a repeated approval id", () => {
		const first = approval("approval-1");
		const arm = createRealtimeApprovalArmState(first, BASE_MS);
		const repeated = reconcileRealtimeApprovalArmState(arm, first, BASE_MS + 1_000);
		expect(repeated).toBe(arm);
		expect(evaluateRealtimeApprovalControl(repeated, BASE_MS + 1_000).approveDisabled).toBe(false);

		const second = approval("approval-2", BASE_MS + 1_000 + REALTIME_COPILOT_APPROVAL_TTL_MS);
		const rearmed = reconcileRealtimeApprovalArmState(arm, second, BASE_MS + 1_000);
		expect(rearmed?.approvalId).toBe("approval-2");
		expect(rearmed?.armedAtMs).toBe(BASE_MS + 1_400);
		expect(evaluateRealtimeApprovalControl(rearmed, BASE_MS + 1_000).approveDisabled).toBe(true);
		expect(evaluateRealtimeApprovalControl(rearmed, BASE_MS + 1_399).approveDisabled).toBe(true);
		expect(evaluateRealtimeApprovalControl(rearmed, BASE_MS + 1_400).approveDisabled).toBe(false);
		expect(reconcileRealtimeApprovalArmState(rearmed, null, BASE_MS + 1_500)).toBeNull();
	});

	test("expires at the 15 s TTL and disables both decisions", () => {
		const arm = createRealtimeApprovalArmState(approval("approval-1"), BASE_MS);
		const beforeExpiry = evaluateRealtimeApprovalControl(arm, BASE_MS + 14_999);
		expect(beforeExpiry.expired).toBe(false);
		expect(beforeExpiry.ready).toBe(true);

		const expired = evaluateRealtimeApprovalControl(arm, BASE_MS + 15_000);
		expect(expired.expired).toBe(true);
		expect(expired.approveDisabled).toBe(true);
		expect(expired.denyDisabled).toBe(true);
		expect(expired.ready).toBe(false);
	});

	test("caps expiry at the TTL and falls back when expiresAt is invalid", () => {
		const farFuture = createRealtimeApprovalArmState(
			approval("approval-1", BASE_MS + 60_000),
			BASE_MS,
		);
		expect(farFuture.expiresAtMs).toBe(BASE_MS + REALTIME_COPILOT_APPROVAL_TTL_MS);

		const malformed = createRealtimeApprovalArmState(
			{ approvalId: "approval-2", expiresAt: "not-a-date" },
			BASE_MS,
		);
		expect(malformed.expiresAtMs).toBe(BASE_MS + REALTIME_COPILOT_APPROVAL_TTL_MS);

		const early = createRealtimeApprovalArmState(approval("approval-3", BASE_MS + 200), BASE_MS);
		const expiredFirst = evaluateRealtimeApprovalControl(early, BASE_MS + 200);
		expect(expiredFirst.expired).toBe(true);
		expect(expiredFirst.arming).toBe(false);
		expect(expiredFirst.approveDisabled).toBe(true);
	});

	test("computes timer delays for the arm and expiry boundaries", () => {
		const arm = createRealtimeApprovalArmState(approval("approval-1"), BASE_MS);
		expect(realtimeApprovalDeadlineDelays(arm, BASE_MS)).toEqual({
			armInMs: 400,
			expireInMs: 15_000,
		});
		expect(realtimeApprovalDeadlineDelays(arm, BASE_MS + 400)).toEqual({
			armInMs: undefined,
			expireInMs: 14_600,
		});
		expect(realtimeApprovalDeadlineDelays(arm, BASE_MS + 15_000)).toEqual({
			armInMs: undefined,
			expireInMs: undefined,
		});
		expect(realtimeApprovalDeadlineDelays(null, BASE_MS)).toEqual({
			armInMs: undefined,
			expireInMs: undefined,
		});
	});
});

describe("realtime approval pill rendering", () => {
	const pending = approval("approval-1");
	const arm = createRealtimeApprovalArmState(pending, BASE_MS);

	test("renders Approve disabled while arming and enabled once armed", () => {
		const armingHtml = renderToStaticMarkup(
			<RealtimeApprovalPill
				approval={pending}
				control={evaluateRealtimeApprovalControl(arm, BASE_MS + 100)}
				resolving={false}
				onResolve={() => {}}
			/>,
		);
		expectDisabledAttribute(buttonMarkup(armingHtml, "Approve"), true);
		expectDisabledAttribute(buttonMarkup(armingHtml, "Deny"), false);
		expect(armingHtml).toContain("Preparing approval…");
		expect(armingHtml).toContain("Synthetic demo objective");

		const armedHtml = renderToStaticMarkup(
			<RealtimeApprovalPill
				approval={pending}
				control={evaluateRealtimeApprovalControl(arm, BASE_MS + 400)}
				resolving={false}
				onResolve={() => {}}
			/>,
		);
		expectDisabledAttribute(buttonMarkup(armedHtml, "Approve"), false);
		expectDisabledAttribute(buttonMarkup(armedHtml, "Deny"), false);
		expect(armedHtml).toContain("Review before allowing the co-pilot to act.");
	});

	test("renders both decisions disabled and marks the pill expired after the TTL", () => {
		const html = renderToStaticMarkup(
			<RealtimeApprovalPill
				approval={pending}
				control={evaluateRealtimeApprovalControl(arm, BASE_MS + 15_000)}
				resolving={false}
				onResolve={() => {}}
			/>,
		);
		expectDisabledAttribute(buttonMarkup(html, "Approve"), true);
		expectDisabledAttribute(buttonMarkup(html, "Deny"), true);
		expect(html).toContain("Approval expired");
	});

	test("renders both decisions disabled while a resolution is in flight", () => {
		const html = renderToStaticMarkup(
			<RealtimeApprovalPill
				approval={pending}
				control={evaluateRealtimeApprovalControl(arm, BASE_MS + 1_000, true)}
				resolving
				onResolve={() => {}}
			/>,
		);
		expectDisabledAttribute(buttonMarkup(html, "Approve"), true);
		expectDisabledAttribute(buttonMarkup(html, "Deny"), true);
		expect(html).toContain("Resolving…");
	});
});

describe("realtime unload beacon", () => {
	const payload = {
		realtimeSessionId: SYNTHETIC_SESSION_ID,
		teardownToken: SYNTHETIC_TEARDOWN_TOKEN,
	};

	test("serializes only the session id and teardown token as JSON", () => {
		const body = buildRealtimeBeaconBody(payload);
		const parsed: unknown = JSON.parse(body);
		expect(parsed).toEqual(payload);
		expect(Object.keys(parsed as Record<string, unknown>).toSorted()).toEqual([
			"realtimeSessionId",
			"teardownToken",
		]);
	});

	test("wraps the JSON string in a text/plain Blob for the beacon-stop endpoint", async () => {
		const request = buildRealtimeBeaconRequest(payload);
		expect(request.url).toBe(REALTIME_COPILOT_BEACON_STOP_PATH);
		expect(request.url).toBe("/api/realtime/beacon-stop");
		expect(request.blob.type.split(";")[0]).toBe("text/plain");
		expect(await request.blob.text()).toBe(request.body);
		expect(JSON.parse(request.body)).toEqual(payload);
	});

	test("calls navigator.sendBeacon with the Blob and reports failures", async () => {
		const calls: Array<{ data: Blob; url: string }> = [];
		const sent = sendRealtimeBeacon(
			{
				sendBeacon: (url, data) => {
					calls.push({ data, url });
					return true;
				},
			},
			payload,
		);
		expect(sent).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("/api/realtime/beacon-stop");
		expect(calls[0]?.data.type.split(";")[0]).toBe("text/plain");
		expect(JSON.parse(await (calls[0]?.data.text() ?? Promise.resolve("")))).toEqual(payload);

		expect(sendRealtimeBeacon(undefined, payload)).toBe(false);
		expect(
			sendRealtimeBeacon(
				{
					sendBeacon: () => {
						throw new Error("synthetic sendBeacon failure");
					},
				},
				payload,
			),
		).toBe(false);
	});
});

describe("realtime event parsing", () => {
	test("maps server inspect zoom hints onto the compositor hints", () => {
		expect(parseRealtimeZoomHint({ zoom: { reset: true } })).toEqual({ reset: true });
		expect(
			parseRealtimeZoomHint({
				zoom: { durationMs: 8_000, roi: { x: 100, y: 100, width: 500, height: 500 } },
			}),
		).toEqual({ roi: { x: 100, y: 100, width: 500, height: 500 } });
		expect(
			parseRealtimeZoomHint({ zoom: { roi: { x: -1, y: 0, width: 10, height: 10 } } }),
		).toBeNull();
	});

	test("extracts interim and final captions with their speaker", () => {
		expect(
			parseRealtimeCaptionEvent({
				server_content: {
					input_transcription: { text: "Synthetic operator line" },
				},
			}),
		).toEqual({ interim: false, source: "user", text: "Synthetic operator line" });
		expect(
			parseRealtimeCaptionEvent({
				server_content: {
					interim_output_transcription: { text: "Synthetic partial reply" },
				},
			}),
		).toEqual({ interim: true, source: "model", text: "Synthetic partial reply" });
		expect(parseRealtimeCaptionEvent({ type: "interaction.turn_complete" })).toBeNull();
	});
});
