"use client";

import { useEffect, useState } from "react";

export const COMPACT_MEDIA_QUERY = "(max-width: 767px)";

export function useCompactViewport(): boolean {
	const [compact, setCompact] = useState(false);

	useEffect(() => {
		if (typeof window === "undefined" || !window.matchMedia) return;
		const mq = window.matchMedia(COMPACT_MEDIA_QUERY);
		const update = () => setCompact(mq.matches);
		update();
		mq.addEventListener?.("change", update);
		return () => mq.removeEventListener?.("change", update);
	}, []);

	return compact;
}
