import {
	pixelBoundsToNormalized,
	type DeviceResolution,
	type DeviceUiNode,
} from "@tsukaima/contracts";

const NODE_TAG_REGEX = /<node\b([^>]*?)\/?>/gu;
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
	if (lower.includes("edittext")) return "textbox";
	if (lower.includes("imagebutton")) return "image_button";
	if (lower.includes("button")) return "button";
	if (lower.includes("checkbox")) return "checkbox";
	if (lower.includes("switch")) return "switch";
	if (lower.includes("textview")) return "text";
	if (lower.includes("imageview")) return "image";
	if (lower.includes("recyclerview") || lower.includes("listview") || lower.includes("scrollview"))
		return "scroll_area";
	return lower;
}

/**
 * Parse Android `uiautomator dump` XML into pruned, normalized [0, 1000] `#ref` UI nodes.
 */
export function parseAndroidUiautomatorXml(
	xml: string,
	resolution: DeviceResolution,
	maxNodes = 80,
): DeviceUiNode[] {
	const nodes: DeviceUiNode[] = [];
	let refCounter = 1;

	for (const match of xml.matchAll(NODE_TAG_REGEX)) {
		if (nodes.length >= maxNodes) break;
		const attrSource = match[1] ?? "";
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
		const scrollable = attrs.get("scrollable") === "true";
		const role = simplifyAndroidRole(attrs.get("class"));
		const interactive = clickable || longClickable || checkable || scrollable || role === "textbox";

		const text = attrs.get("text")?.trim() ?? "";
		const contentDesc = attrs.get("content-desc")?.trim() ?? "";
		const resourceId = attrs.get("resource-id")?.trim() ?? "";
		const label = text.length > 0 ? text : contentDesc;

		if (!interactive && label.length === 0) continue;

		const bounds = pixelBoundsToNormalized({ x1, x2, y1, y2 }, resolution);
		const packageName = attrs.get("package")?.trim();
		const enabled = attrs.get("enabled") !== "false";
		const focused = attrs.get("focused") === "true";

		nodes.push({
			bounds,
			enabled,
			...(focused ? { focused: true } : {}),
			interactive,
			...(label.length > 0 ? { label: label.slice(0, 512) } : {}),
			...(packageName !== undefined && packageName.length > 0 ? { packageName } : {}),
			ref: `#${refCounter}`,
			...(resourceId.length > 0 ? { resourceId: resourceId.slice(0, 256) } : {}),
			role,
			...(role === "textbox" && text.length > 0 ? { value: text.slice(0, 512) } : {}),
		});
		refCounter += 1;
	}

	return nodes;
}
