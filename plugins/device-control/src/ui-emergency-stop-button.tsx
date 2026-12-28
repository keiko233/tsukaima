"use client";

import { Button, IconButton, usePluginI18n } from "@tsukaima/sdk/ui";
import { OctagonX } from "lucide-react";
import { useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { useEmergencyStop } from "./ui-device-hooks.tsx";

/**
 * Shared one-click emergency stop control for every live device surface (P-PL-09, P-PL-17):
 * stage header, console dialog, fullscreen container, pop-out window, and floating viewer.
 * Never asks for confirmation, never disables on pending actions or disconnect, and reports
 * failures visibly inside the host surface via `onError` (and optional inline message).
 */
export function DeviceEmergencyStopButton(props: {
	readonly iconOnly?: boolean;
	readonly onError?: (message: string | null) => void;
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot | null) => void;
	readonly showInlineError?: boolean;
	readonly size?: "sm" | "md";
}) {
	const t = usePluginI18n();
	const {
		iconOnly = false,
		onError,
		onSnapshotChange,
		showInlineError = false,
		size = "sm",
	} = props;
	const [lastError, setLastError] = useState<string | null>(null);
	const trigger = useEmergencyStop(onSnapshotChange, (msg) => {
		setLastError(msg);
		onError?.(msg);
	});

	const handleClick = () => {
		setLastError(null);
		onError?.(null);
		void trigger();
	};

	const label = t.t("emergency_stop");
	const control = iconOnly ? (
		<IconButton
			destructive
			icon={<OctagonX />}
			label={label}
			size={size}
			onClick={handleClick}
		/>
	) : (
		<Button leadingIcon={<OctagonX />} size={size} variant="danger" onClick={handleClick}>
			{label}
		</Button>
	);

	if (!showInlineError || lastError === null) return control;

	return (
		<span className="inline-flex min-w-0 flex-wrap items-center gap-2">
			{control}
			<span className="max-w-64 truncate text-xs text-destructive" role="alert">
				{t.t("emergency_stop_failed", { error: lastError })}
			</span>
		</span>
	);
}
