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
		items[(currentIndex + 1 + items.length) % items.length]?.focus();
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		items[(currentIndex - 1 + items.length) % items.length]?.focus();
	} else if (event.key === "Home") {
		event.preventDefault();
		items[0]?.focus();
	} else if (event.key === "End") {
		event.preventDefault();
		items[items.length - 1]?.focus();
	} else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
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
