import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ui from "@tsukaima/ui";
import {
	CONTRAST_PAIRS,
	contrastRatio,
	parseCssColor,
	relativeLuminance,
} from "./gallery-contrast";

// Generated messages are Vite virtual modules, so a test process cannot load them.
mock.module("@/paraglide/messages", () => ({ m: {} }));

const { GALLERY_EXCLUDED_COMPONENT_EXPORTS, GALLERY_REGISTRY } = await import("./gallery-registry");

function extractCssVars(css: string, selector: string): Map<string, string> {
	const map = new Map<string, string>();
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const blockMatch = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "u").exec(css);
	if (!blockMatch?.[1]) return map;
	for (const match of blockMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gu)) {
		if (match[1] && match[2]) map.set(match[1], match[2].trim());
	}
	return map;
}

describe("component gallery registry", () => {
	test("covers every component exported from @tsukaima/ui", () => {
		const exportedComponents = Object.entries(ui)
			.filter(([name, value]) => {
				if (!/^[A-Z]/u.test(name) || /^[A-Z0-9_]+$/u.test(name)) return false;
				return typeof value === "function";
			})
			.map(([name]) => name)
			.filter((name) => !GALLERY_EXCLUDED_COMPONENT_EXPORTS.includes(name))
			.toSorted();

		const covered = new Set<string>();
		for (const entry of GALLERY_REGISTRY) {
			for (const symbol of entry.exports) {
				covered.add(symbol);
			}
		}

		const missing = exportedComponents.filter((name) => !covered.has(name));
		expect(missing).toEqual([]);
	});

	test("uses unique kebab-case ids, unique names, and unique open keys", () => {
		const ids = new Set<string>();
		const names = new Set<string>();
		const openKeys = new Set<string>();

		for (const entry of GALLERY_REGISTRY) {
			expect(entry.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
			expect(ids.has(entry.id)).toBe(false);
			ids.add(entry.id);

			expect(names.has(entry.name)).toBe(false);
			names.add(entry.name);

			for (const key of entry.openKeys ?? []) {
				expect(openKeys.has(key)).toBe(false);
				openKeys.add(key);
			}
		}
	});
});

describe("gallery contrast calculations", () => {
	test("parses hex and rgb values accurately", () => {
		expect(parseCssColor("rgb(18, 52, 86)")).toEqual({ r: 18, g: 52, b: 86 });
		expect(parseCssColor("rgba(255 255 255 / 0.5)")).toEqual({ r: 255, g: 255, b: 255 });
		expect(parseCssColor("invalid")).toBeNull();
	});

	test("computes expected WCAG contrast bounds", () => {
		const dark = { r: 0, g: 0, b: 0 };
		const light = { r: 255, g: 255, b: 255 };
		expect(relativeLuminance(dark)).toBe(0);
		expect(relativeLuminance(light)).toBeCloseTo(1, 5);
		expect(contrastRatio(dark, light)).toBeCloseTo(21, 1);
	});

	test("all foundational light and dark token pairs meet F-COL-06", () => {
		const css = readFileSync(resolve(import.meta.dir, "../../../app.css"), "utf8");
		const lightVars = extractCssVars(css, ":root,\n.light");
		const darkVars = extractCssVars(css, ".dark");

		expect(lightVars.size).toBeGreaterThan(20);
		expect(darkVars.size).toBeGreaterThan(20);

		for (const pair of CONTRAST_PAIRS) {
			const lFg = parseCssColor(lightVars.get(pair.foregroundVar) ?? "");
			const lBg = parseCssColor(lightVars.get(pair.backgroundVar) ?? "");
			const dFg = parseCssColor(darkVars.get(pair.foregroundVar) ?? "");
			const dBg = parseCssColor(darkVars.get(pair.backgroundVar) ?? "");
			expect(lFg, `light ${pair.foregroundVar}`).not.toBeNull();
			expect(lBg, `light ${pair.backgroundVar}`).not.toBeNull();
			expect(dFg, `dark ${pair.foregroundVar}`).not.toBeNull();
			expect(dBg, `dark ${pair.backgroundVar}`).not.toBeNull();
			expect(contrastRatio(lFg!, lBg!), `light ${pair.label}`).toBeGreaterThanOrEqual(
				pair.minRatio,
			);
			expect(contrastRatio(dFg!, dBg!), `dark ${pair.label}`).toBeGreaterThanOrEqual(pair.minRatio);
		}
	});
});
