import type { KeyboardEvent, MutableRefObject } from "react";

export interface MenuTypeaheadState {
	text: string;
	timer: number;
}

export function handleCompactMenuKeyDown(
	event: KeyboardEvent<HTMLDivElement>,
	typeaheadRef: MutableRefObject<MenuTypeaheadState>,
): void {
	const items = Array.from(
		event.currentTarget.querySelectorAll<HTMLElement>(
			'[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
		),
	);
	if (items.length === 0) return;
	const currentIndex = document.activeElement
		? items.indexOf(document.activeElement as HTMLElement)
		: -1;

	if (event.key === "ArrowDown") {
		event.preventDefault();
		const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % items.length;
		items[nextIndex]?.focus();
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		const prevIndex =
			currentIndex === -1 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
		items[prevIndex]?.focus();
	} else if (event.key === "Home") {
		event.preventDefault();
		items[0]?.focus();
	} else if (event.key === "End") {
		event.preventDefault();
		items[items.length - 1]?.focus();
	} else if (
		event.key.length === 1 &&
		event.key !== " " &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.altKey
	) {
		window.clearTimeout(typeaheadRef.current.timer);
		typeaheadRef.current.text += event.key.toLowerCase();
		typeaheadRef.current.timer = window.setTimeout(() => {
			typeaheadRef.current.text = "";
		}, 500);
		const needle = typeaheadRef.current.text;
		const match = items.find((item) => item.textContent?.trim().toLowerCase().startsWith(needle));
		if (match) {
			event.preventDefault();
			match.focus();
		}
	}
}
