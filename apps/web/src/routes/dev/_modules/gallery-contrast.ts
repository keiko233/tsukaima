export interface RgbColor {
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

export interface ContrastPairDef {
	readonly id: string;
	readonly label: string;
	readonly foregroundVar: string;
	readonly backgroundVar: string;
	readonly minRatio: 4.5 | 3;
	readonly kind: "text" | "ui";
}

export interface ComputedContrastRow extends ContrastPairDef {
	readonly lightRatio: number | null;
	readonly darkRatio: number | null;
	readonly lightHex: string;
	readonly darkHex: string;
}

export const CONTRAST_PAIRS: readonly ContrastPairDef[] = [
	{
		id: "ink-on-bg",
		label: "ink / background",
		foregroundVar: "--ink",
		backgroundVar: "--paper",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "ink-soft-on-bg",
		label: "ink-soft / background",
		foregroundVar: "--ink-soft",
		backgroundVar: "--paper",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "muted-on-bg",
		label: "muted-foreground / background",
		foregroundVar: "--muted-ink",
		backgroundVar: "--paper",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "muted-on-sidebar",
		label: "muted-foreground / sidebar",
		foregroundVar: "--muted-ink",
		backgroundVar: "--side",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "muted-on-sunk",
		label: "muted-foreground / sunk",
		foregroundVar: "--muted-ink",
		backgroundVar: "--sunk",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "primary-fg-on-primary",
		label: "primary-foreground / primary",
		foregroundVar: "--primary-ink",
		backgroundVar: "--primary-fill",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "accent-on-accent-soft",
		label: "accent-ink / accent-soft",
		foregroundVar: "--accent-ink",
		backgroundVar: "--accent-soft",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "success-on-success-soft",
		label: "success / success-soft",
		foregroundVar: "--ok",
		backgroundVar: "--ok-soft",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "warning-on-warning-soft",
		label: "warning / warning-soft",
		foregroundVar: "--warn",
		backgroundVar: "--warn-soft",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "destructive-on-destructive-soft",
		label: "destructive / destructive-soft",
		foregroundVar: "--bad",
		backgroundVar: "--bad-soft",
		minRatio: 4.5,
		kind: "text",
	},
	{
		id: "input-on-card",
		label: "input / card",
		foregroundVar: "--field",
		backgroundVar: "--card",
		minRatio: 3,
		kind: "ui",
	},
	{
		id: "ring-on-bg",
		label: "ring / background",
		foregroundVar: "--accent-ink",
		backgroundVar: "--paper",
		minRatio: 3,
		kind: "ui",
	},
];

export function parseCssColor(raw: string): RgbColor | null {
	const value = raw.trim().toLowerCase();
	if (value.startsWith("#")) {
		const hex = value.slice(1);
		if (hex.length === 3) {
			const r = Number.parseInt(hex.charAt(0) + hex.charAt(0), 16);
			const g = Number.parseInt(hex.charAt(1) + hex.charAt(1), 16);
			const b = Number.parseInt(hex.charAt(2) + hex.charAt(2), 16);
			return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
		}
		if (hex.length === 6) {
			const r = Number.parseInt(hex.slice(0, 2), 16);
			const g = Number.parseInt(hex.slice(2, 4), 16);
			const b = Number.parseInt(hex.slice(4, 6), 16);
			return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
		}
		return null;
	}
	const rgbMatch =
		/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[\s,]\s*(\d+(?:\.\d+)?)\s*[\s,]\s*(\d+(?:\.\d+)?)/u.exec(value);
	if (!rgbMatch) return null;
	const r = Number(rgbMatch[1]);
	const g = Number(rgbMatch[2]);
	const b = Number(rgbMatch[3]);
	if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
	return { r, g, b };
}

function srgbToLinear(channel: number): number {
	const normalized = Math.min(255, Math.max(0, channel)) / 255;
	return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: RgbColor): number {
	return (
		0.2126 * srgbToLinear(color.r) + 0.7152 * srgbToLinear(color.g) + 0.0722 * srgbToLinear(color.b)
	);
}

export function contrastRatio(foreground: RgbColor, background: RgbColor): number {
	const l1 = relativeLuminance(foreground);
	const l2 = relativeLuminance(background);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

export function computeContrastRows(lightEl: Element, darkEl: Element): ComputedContrastRow[] {
	const lightStyle = getComputedStyle(lightEl);
	const darkStyle = getComputedStyle(darkEl);
	return CONTRAST_PAIRS.map((pair) => {
		const lightFgRaw = lightStyle.getPropertyValue(pair.foregroundVar).trim();
		const lightBgRaw = lightStyle.getPropertyValue(pair.backgroundVar).trim();
		const darkFgRaw = darkStyle.getPropertyValue(pair.foregroundVar).trim();
		const darkBgRaw = darkStyle.getPropertyValue(pair.backgroundVar).trim();
		const lightFg = parseCssColor(lightFgRaw);
		const lightBg = parseCssColor(lightBgRaw);
		const darkFg = parseCssColor(darkFgRaw);
		const darkBg = parseCssColor(darkBgRaw);
		return {
			...pair,
			lightRatio: lightFg && lightBg ? contrastRatio(lightFg, lightBg) : null,
			darkRatio: darkFg && darkBg ? contrastRatio(darkFg, darkBg) : null,
			lightHex: lightFgRaw,
			darkHex: darkFgRaw,
		};
	});
}

export function formatContrastRatio(ratio: number | null): string {
	return ratio === null ? "—" : `${ratio.toFixed(2)}:1`;
}
