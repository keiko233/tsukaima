import {
	pixelBoundsToNormalized,
	type DeviceA11yAction,
	type DeviceResolution,
	type DeviceUiNode,
} from "@tsukaima/contracts";

const TAG_TOKEN_REGEX = /<\/?node\b([^>]*?)(\/?)>/gu;
const ATTR_REGEX = /([a-zA-Z0-9_:-]+)="([^"]*)"/gu;
const BOUNDS_REGEX = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/u;

function decodeXmlEntities(raw: string): string {
	return raw
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&")
		.replace(/&#(\d+);/gu, (_m, dec: string) => String.fromCodePoint(Number(dec)))
		.replace(/&#x([0-9a-fA-F]+);/gu, (_m, hex: string) =>
			String.fromCodePoint(Number.parseInt(hex, 16)),
		);
}

function simplifyAndroidRole(className: string | undefined): string {
	if (className === undefined || className.length === 0) return "view";
	const tail = className.split(".").at(-1) ?? className;
	const lower = tail.toLowerCase();
	if (lower.includes("edittext") || lower.includes("autocompletetextview")) return "textbox";
	if (lower.includes("imagebutton") || lower.includes("floatingactionbutton"))
		return "image_button";
	if (lower.includes("radiobutton")) return "radio_button";
	if (lower.includes("togglebutton")) return "toggle_button";
	if (lower.includes("button")) return "button";
	if (lower.includes("checkbox") || lower.includes("checkedtextview")) return "checkbox";
	if (lower.includes("switch")) return "switch";
	if (lower.includes("seekbar") || lower.includes("slider")) return "slider";
	if (lower.includes("spinner")) return "combobox";
	if (lower.includes("tab")) return "tab";
	if (lower.includes("textview")) return "text";
	if (lower.includes("imageview")) return "image";
	if (
		lower.includes("recyclerview") ||
		lower.includes("listview") ||
		lower.includes("scrollview") ||
		lower.includes("viewpager")
	) {
		return "scroll_area";
	}
	return lower;
}

function inferAndroidActions(flags: {
	readonly checkable: boolean;
	readonly clickable: boolean;
	readonly editable: boolean;
	readonly enabled: boolean;
	readonly focusable: boolean;
	readonly longClickable: boolean;
	readonly role: string;
	readonly scrollable: boolean;
}): readonly DeviceA11yAction[] {
	if (!flags.enabled) return [];
	const actions: DeviceA11yAction[] = [];
	if (flags.clickable || flags.checkable || flags.editable) actions.push("click");
	if (flags.longClickable) actions.push("long_click");
	if (flags.focusable || flags.editable) actions.push("focus");
	if (flags.editable) {
		actions.push("set_text", "clear_text");
	}
	if (flags.scrollable) {
		actions.push("scroll_forward", "scroll_backward");
	}
	if (flags.role === "combobox") {
		actions.push("expand");
	}
	return actions;
}

/**
 * Parse Android `uiautomator dump` XML into pruned, normalized [0, 1000] `#ref` UI nodes
 * enriched with semantic accessibility states, tree depth, and supported actions.
 */
export function parseAndroidUiautomatorXml(
	xml: string,
	resolution: DeviceResolution,
	maxNodes = 80,
): DeviceUiNode[] {
	const nodes: DeviceUiNode[] = [];
	let refCounter = 1;
	let currentDepth = 0;

	for (const match of xml.matchAll(TAG_TOKEN_REGEX)) {
		const fullToken = match[0] ?? "";
		if (fullToken.startsWith("</")) {
			currentDepth = Math.max(0, currentDepth - 1);
			continue;
		}
		const attrSource = match[1] ?? "";
		const selfClosing = (match[2] ?? "") === "/";
		const nodeDepth = currentDepth;
		if (!selfClosing) {
			currentDepth += 1;
		}
		if (nodes.length >= maxNodes) continue;

		const attrs = new Map<string, string>();
		for (const attrMatch of attrSource.matchAll(ATTR_REGEX)) {
			const key = attrMatch[1];
			const val = attrMatch[2];
			if (key !== undefined && val !== undefined) {
				attrs.set(key, decodeXmlEntities(val));
			}
		}
		if (attrs.get("visible-to-user") === "false") continue;
		const boundsRaw = attrs.get("bounds");
		if (boundsRaw === undefined) continue;
		const boundsMatch = BOUNDS_REGEX.exec(boundsRaw.trim());
		if (boundsMatch === null) continue;
		const x1 = Number(boundsMatch[1]);
		const y1 = Number(boundsMatch[2]);
		const x2 = Number(boundsMatch[3]);
		const y2 = Number(boundsMatch[4]);
		if (x2 <= x1 || y2 <= y1) continue;

		const clickable = attrs.get("clickable") === "true";
		const longClickable = attrs.get("long-clickable") === "true";
		const checkable = attrs.get("checkable") === "true";
		const checked = attrs.get("checked") === "true";
		const scrollable = attrs.get("scrollable") === "true";
		const focusable = attrs.get("focusable") === "true";
		const focused = attrs.get("focused") === "true";
		const selected = attrs.get("selected") === "true";
		const password = attrs.get("password") === "true";
		const enabled = attrs.get("enabled") !== "false";
		const role = simplifyAndroidRole(attrs.get("class"));
		const editable = role === "textbox";
		const interactive = clickable || longClickable || checkable || scrollable || editable;

		const text = attrs.get("text")?.trim() ?? "";
		const contentDesc = attrs.get("content-desc")?.trim() ?? "";
		const resourceId = attrs.get("resource-id")?.trim() ?? "";
		const label = text.length > 0 ? text : contentDesc;

		if (!interactive && label.length === 0) continue;

		const bounds = pixelBoundsToNormalized({ x1, x2, y1, y2 }, resolution);
		const packageName = attrs.get("package")?.trim();
		const actions = inferAndroidActions({
			checkable,
			clickable,
			editable,
			enabled,
			focusable,
			longClickable,
			role,
			scrollable,
		});

		nodes.push({
			...(actions.length > 0 ? { actions: [...actions] } : {}),
			bounds,
			...(checkable ? { checkable: true } : {}),
			...(checkable || checked ? { checked } : {}),
			...(contentDesc.length > 0 && text.length > 0 && contentDesc !== text
				? { contentDescription: contentDesc.slice(0, 512) }
				: {}),
			depth: nodeDepth,
			...(editable ? { editable: true } : {}),
			enabled,
			...(focused ? { focused: true } : {}),
			interactive,
			...(label.length > 0 ? { label: label.slice(0, 512) } : {}),
			...(packageName !== undefined && packageName.length > 0 ? { packageName } : {}),
			...(password ? { password: true } : {}),
			ref: `#${refCounter}`,
			...(resourceId.length > 0 ? { resourceId: resourceId.slice(0, 256) } : {}),
			role,
			...(scrollable ? { scrollable: true } : {}),
			...(selected ? { selected: true } : {}),
			...(editable && text.length > 0 ? { value: text.slice(0, 512) } : {}),
		});
		refCounter += 1;
	}

	return nodes;
}
