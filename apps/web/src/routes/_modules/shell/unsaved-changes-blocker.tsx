"use client";

import { useBlocker } from "@tanstack/react-router";
import { useUnsavedChangesController } from "@tsukaima/ui/components/unsaved-changes";
import { useEffect } from "react";

export function shouldBlockNavigation(
	current: { pathname: string },
	next: { pathname: string },
	dirty: boolean,
): boolean {
	if (!dirty) return false;
	return current.pathname !== next.pathname;
}

export function UnsavedChangesBlocker() {
	const { dirty, prompt } = useUnsavedChangesController();
	const blocker = useBlocker({
		shouldBlockFn: ({ current, next }) => shouldBlockNavigation(current, next, dirty),
		enableBeforeUnload: dirty,
		withResolver: true,
	});

	useEffect(() => {
		if (blocker.status !== "blocked") return;
		prompt({
			proceed: () => blocker.proceed(),
			cancel: () => blocker.reset(),
		});
	}, [blocker, prompt]);

	return null;
}
