"use client";

import { Button, EmptyState, usePluginI18n } from "@tsukaima/sdk/ui";
import { MonitorOff, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { DeviceLiveViewer } from "./ui-live-viewer.tsx";

/**
 * Full-window read-only viewer for `window.open` popups. The popup loads the regular WebUI route
 * (own JS context, own console socket) and this component covers the shell chrome.
 */
export function DevicePopupViewer(props: {
	readonly snapshot: DeviceControlSnapshot | null;
	readonly targetId: string;
}) {
	const t = usePluginI18n();
	const { snapshot, targetId } = props;
	const target = snapshot?.nodes
		.flatMap((node) => node.targets)
		.find((candidate) => candidate.targetId === targetId);
	const title = target?.label ?? targetId;
	const [previousTitle] = useState(() => (typeof document === "undefined" ? "" : document.title));

	useEffect(() => {
		document.title = `${title} · ${t.t("viewer_popup_title_suffix")}`;
		return () => {
			document.title = previousTitle;
		};
	}, [previousTitle, t, title]);

	return (
		<div className="fixed inset-0 z-50 flex flex-col bg-background text-ink">
			{target !== undefined ? (
				<DeviceLiveViewer className="flex-1" maxWidth={1_920} target={target} />
			) : (
				<div className="flex flex-1 items-center justify-center bg-sunk">
					<EmptyState
						action={
							snapshot !== null ? (
								<Button leadingIcon={<X />} size="sm" variant="secondary" onClick={() => window.close()}>
									{t.t("viewer_close")}
								</Button>
							) : undefined
						}
						description={<code className="font-mono text-xs">{targetId}</code>}
						icon={<MonitorOff aria-hidden="true" className="size-6" />}
						title={snapshot === null ? t.t("preview_loading") : t.t("viewer_target_offline")}
					/>
				</div>
			)}
		</div>
	);
}
