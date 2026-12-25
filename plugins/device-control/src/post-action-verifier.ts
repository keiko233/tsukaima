import type { DeviceObservationResult, UiTreeDiff } from "@tsukaima/contracts";
import { computeUiTreeDiff } from "./ui-quiescence.ts";

/**
 * [LITERATURE-FIRST] Post-Action Verification & ROI Delta Checker (ADR 0017).
 *
 * Verifies whether a dispatched GUI action actually changed UI state by
 * combining bounded A11y tree diffs, expected text assertions, active app
 * transition checks, and frame-payload change detection.
 */

export type PostActionVerdict = "verified" | "no_effect" | "unexpected_app_switch";

export interface PostActionVerificationInput {
	readonly after: DeviceObservationResult;
	readonly allowAppSwitch?: boolean | undefined;
	readonly before: DeviceObservationResult;
	readonly expectedText?: string | undefined;
}

export interface PostActionVerificationReport {
	readonly appChanged: boolean;
	readonly frameChanged: boolean;
	readonly retryHint?: string | undefined;
	readonly uiDiff: UiTreeDiff;
	readonly verdict: PostActionVerdict;
}

function appIdentity(obs: DeviceObservationResult): string {
	return obs.activeApp?.packageName ?? obs.activeApp?.appId ?? obs.activeApp?.title ?? "unknown";
}

export function verifyPostActionEffect(
	input: PostActionVerificationInput,
): PostActionVerificationReport {
	const beforeApp = appIdentity(input.before);
	const afterApp = appIdentity(input.after);
	const appChanged = beforeApp !== afterApp;
	const uiDiff = computeUiTreeDiff(input.before.uiNodes, input.after.uiNodes);
	const treeTextChanged = (input.before.compactTree ?? "") !== (input.after.compactTree ?? "");
	const frameChanged =
		(input.before.frame?.base64Data ?? "") !== (input.after.frame?.base64Data ?? "");

	if (appChanged && input.allowAppSwitch !== true) {
		return {
			appChanged,
			frameChanged,
			retryHint: `Active app switched unexpectedly (${beforeApp} -> ${afterApp}); verify foreground window before continuing.`,
			uiDiff,
			verdict: "unexpected_app_switch",
		};
	}

	if (input.expectedText !== undefined && input.expectedText.trim().length > 0) {
		const needle = input.expectedText.trim().toLowerCase();
		const haystack = (input.after.compactTree ?? "").toLowerCase();
		if (haystack.includes(needle)) {
			return {
				appChanged,
				frameChanged,
				uiDiff,
				verdict: "verified",
			};
		}
		return {
			appChanged,
			frameChanged,
			retryHint: `Expected text "${input.expectedText}" did not appear after action; zoom in with ROI or re-ground target.`,
			uiDiff,
			verdict: "no_effect",
		};
	}

	const structuralChange =
		uiDiff.added.length > 0 ||
		uiDiff.changed.length > 0 ||
		uiDiff.removed.length > 0 ||
		treeTextChanged;
	if (structuralChange || frameChanged || appChanged) {
		return {
			appChanged,
			frameChanged,
			uiDiff,
			verdict: "verified",
		};
	}

	return {
		appChanged,
		frameChanged,
		retryHint:
			"Neither UI tree nor frame changed after action; target may have missed or required ROI zoom / longer quiescence.",
		uiDiff,
		verdict: "no_effect",
	};
}
