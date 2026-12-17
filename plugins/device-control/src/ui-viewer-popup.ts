import { DEVICE_CONTROL_PLUGIN_ID } from "./manifest.ts";
import { getBrowserWindow } from "./ui-browser-window.ts";

export const DEVICE_VIEWER_POPUP_VIEW_PREFIX = "popup:";

export function parseViewerPopupTargetId(subView: string | undefined): string | null {
	if (subView === undefined || !subView.startsWith(DEVICE_VIEWER_POPUP_VIEW_PREFIX)) return null;
	const targetId = subView.slice(DEVICE_VIEWER_POPUP_VIEW_PREFIX.length);
	return targetId.length > 0 ? targetId : null;
}

export function buildViewerPopupUrl(origin: string, targetId: string): string {
	const params = new URLSearchParams({
		panel: "overview",
		view: `${DEVICE_VIEWER_POPUP_VIEW_PREFIX}${targetId}`,
	});
	return `${origin}/plugins/${DEVICE_CONTROL_PLUGIN_ID}?${params.toString()}`;
}

/**
 * Opens (or re-focuses) a standalone read-only viewer window for one target. The window name is
 * per target so repeated clicks reuse the same window. Must run inside a user gesture or the
 * browser's popup blocker will refuse it; returns false in that case.
 */
export function openDeviceViewerPopup(targetId: string): boolean {
	const win = getBrowserWindow();
	if (win === null) return false;
	const width = Math.min(1_280, Math.round(win.screen.availWidth * 0.7));
	const height = Math.min(800, Math.round(win.screen.availHeight * 0.7));
	const popup = win.open(
		buildViewerPopupUrl(win.location.origin, targetId),
		`tsukaima-device-viewer:${targetId}`,
		`popup=yes,width=${width},height=${height}`,
	);
	if (popup === null) return false;
	popup.focus();
	return true;
}
