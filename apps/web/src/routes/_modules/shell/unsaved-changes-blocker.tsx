"use client";

import { useBlocker } from "@tanstack/react-router";
import { useUnsavedChangesController } from "@tsukaima/ui/components/unsaved-changes";
import { useEffect, useRef } from "react";

export function shouldBlockNavigation(
	current: { pathname: string },
	next: { pathname: string },
	dirty: boolean,
): boolean {
	if (!dirty) return false;
	return current.pathname !== next.pathname;
}

export function UnsavedChangesBlocker() {
	const { dirty, hasDirty, prompt } = useUnsavedChangesController();
	const blocker = useBlocker({
		shouldBlockFn: ({ current, next }) => shouldBlockNavigation(current, next, hasDirty()),
		enableBeforeUnload: dirty,
		withResolver: true,
	});
	const blockerRef = useRef(blocker);
	blockerRef.current = blocker;
	const promptedRef = useRef(false);

	useEffect(() => {
		if (blocker.status !== "blocked") {
			promptedRef.current = false;
			return;
		}
		if (promptedRef.current) return;
		promptedRef.current = true;
		prompt({
			proceed: () => blockerRef.current.proceed?.(),
			cancel: () => blockerRef.current.reset?.(),
		});
	}, [blocker.status, prompt]);

	return null;
}
