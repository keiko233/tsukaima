"use client";

import { useEffect, useId, type RefObject } from "react";

export type BottomChromeSlot = "tab-bar" | "save-bar";

export const BOTTOM_CHROME_VARS: Readonly<Record<BottomChromeSlot, string>> = {
	"tab-bar": "--tsukaima-tab-bar-height",
	"save-bar": "--tsukaima-save-bar-height",
};

const slotHeights: Record<BottomChromeSlot, Map<string, number>> = {
	"tab-bar": new Map(),
	"save-bar": new Map(),
};

function syncSlotVar(slot: BottomChromeSlot): void {
	if (typeof document === "undefined") return;
	const entries = slotHeights[slot];
	const cssVar = BOTTOM_CHROME_VARS[slot];
	if (entries.size === 0) {
		document.documentElement.style.removeProperty(cssVar);
		return;
	}
	let max = 0;
	for (const height of entries.values()) {
		if (height > max) max = height;
	}
	if (max <= 0) {
		document.documentElement.style.removeProperty(cssVar);
	} else {
		document.documentElement.style.setProperty(cssVar, `${Math.ceil(max)}px`);
	}
}

export function setBottomChromeHeight(slot: BottomChromeSlot, id: string, height: number): void {
	slotHeights[slot].set(id, height);
	syncSlotVar(slot);
}

export function clearBottomChromeHeight(slot: BottomChromeSlot, id: string): void {
	slotHeights[slot].delete(id);
	syncSlotVar(slot);
}

export function getBottomChromeOffsetCss(gapPx = 20): string {
	return `calc(var(${BOTTOM_CHROME_VARS["tab-bar"]}, 0px) + var(${BOTTOM_CHROME_VARS["save-bar"]}, 0px) + ${gapPx}px)`;
}

export function usePublishBottomChromeHeight(
	slot: BottomChromeSlot,
	ref: RefObject<HTMLElement | null>,
	active = true,
): void {
	const id = useId();
	useEffect(() => {
		if (!active || typeof window === "undefined") return;
		const element = ref.current;
		if (!element) return;

		const update = () => {
			setBottomChromeHeight(slot, id, element.getBoundingClientRect().height);
		};
		update();

		if (typeof ResizeObserver === "undefined") {
			return () => clearBottomChromeHeight(slot, id);
		}
		const observer = new ResizeObserver(update);
		observer.observe(element);
		return () => {
			observer.disconnect();
			clearBottomChromeHeight(slot, id);
		};
	}, [active, id, ref, slot]);
}
