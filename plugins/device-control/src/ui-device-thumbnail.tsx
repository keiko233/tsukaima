"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { usePluginI18n } from "@tsukaima/sdk/ui";
import { MonitorOff, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { buildDeviceFrameHttpUrl, computeThumbnailRetryDelayMs } from "./ui-target-card.tsx";

export function DeviceSidebarThumbnail({ target }: { readonly target: DeviceTargetDescriptor }) {
	const t = usePluginI18n();
	const canCapture = target.capabilities.includes("frame.capture");
	const [tick, setTick] = useState(1);
	const [loaded, setLoaded] = useState(false);
	const [failed, setFailed] = useState(false);
	const [errors, setErrors] = useState(0);

	useEffect(() => {
		setLoaded(false);
		setFailed(false);
		setErrors(0);
	}, [target.captureBackend, target.targetId]);

	useEffect(() => {
		if (!canCapture || typeof document === "undefined") return;
		if (!loaded && !failed) return;
		const delayMs = computeThumbnailRetryDelayMs(failed ? errors : 0);
		if (delayMs === null) return;
		const waitMs = Math.max(delayMs, 4_000);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = () => {
			timer = setTimeout(() => {
				if (document.visibilityState === "visible") setTick((prev) => prev + 1);
				else schedule();
			}, waitMs);
		};
		schedule();
		return () => {
			if (timer !== undefined) clearTimeout(timer);
		};
	}, [canCapture, errors, failed, loaded, tick]);

	if (!canCapture) {
		return (
			<div className="flex h-30 w-full items-center justify-center rounded-lg bg-sunk text-muted-foreground">
				<Terminal aria-hidden="true" className="size-6" />
			</div>
		);
	}

	const frameUrl = buildDeviceFrameHttpUrl({
		fresh: false,
		maxWidth: 480,
		som: false,
		targetId: target.targetId,
		tick,
	});

	return (
		<div className="relative h-30 w-full overflow-hidden rounded-lg bg-sunk">
			{failed ? (
				<div className="flex size-full flex-col items-center justify-center gap-1 text-muted-foreground">
					<MonitorOff aria-hidden="true" className="size-6" />
					<span className="text-xs">{t.t("stage_paused")}</span>
				</div>
			) : (
				<img
					alt={target.label || target.targetId}
					className="size-full object-cover"
					decoding="async"
					loading="lazy"
					src={frameUrl}
					onError={() => {
						setLoaded(false);
						setFailed(true);
						setErrors((prev) => prev + 1);
					}}
					onLoad={() => {
						setErrors(0);
						setFailed(false);
						setLoaded(true);
					}}
				/>
			)}
		</div>
	);
}

export function OfflineDeviceThumbnail() {
	return (
		<div className="flex h-30 w-full items-center justify-center rounded-lg bg-sunk text-muted-foreground">
			<MonitorOff aria-hidden="true" className="size-6" />
		</div>
	);
}
