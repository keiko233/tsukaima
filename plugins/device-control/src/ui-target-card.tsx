"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Button,
	IconButton,
	StatusBadge,
	Tag,
	usePluginI18n,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import {
	ExternalLink,
	Monitor,
	MonitorPlay,
	PictureInPicture2,
	RefreshCw,
	Smartphone,
	Terminal,
	Video,
	VideoOff,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DEVICE_CONTROL_PLUGIN_ID, DEVICE_FRAME_INGRESS_SUBPATH } from "./manifest.ts";
import { DeviceLiveViewer } from "./ui-live-viewer.tsx";
import { openDeviceViewerPopup } from "./ui-viewer-popup.ts";
import { openFloatingViewer } from "./ui-viewer-store.ts";

const LIVE_PREF_KEY = "tsukaima.device-control.card-live";

function readLivePreference(): boolean {
	try {
		return window.localStorage.getItem(LIVE_PREF_KEY) !== "off";
	} catch {
		return true;
	}
}

function writeLivePreference(live: boolean): void {
	try {
		window.localStorage.setItem(LIVE_PREF_KEY, live ? "on" : "off");
	} catch {}
}

function useActivelyVisible(): readonly [React.RefObject<HTMLDivElement | null>, boolean] {
	const ref = useRef<HTMLDivElement | null>(null);
	const [intersecting, setIntersecting] = useState(true);
	const [tabVisible, setTabVisible] = useState(
		() => typeof document === "undefined" || document.visibilityState === "visible",
	);
	useEffect(() => {
		const el = ref.current;
		if (el === null || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) => {
			setIntersecting(entries.some((entry) => entry.isIntersecting));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		const onChange = () => setTabVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	return [ref, intersecting && tabVisible];
}

const THUMBNAIL_REFRESH_MS = 1_800;
const THUMBNAIL_MAX_ERROR_RETRIES = 3;
const THUMBNAIL_MAX_BACKOFF_MS = 30_000;

export function computeThumbnailRetryDelayMs(consecutiveErrors: number): number | null {
	if (consecutiveErrors <= 0) return THUMBNAIL_REFRESH_MS;
	if (consecutiveErrors > THUMBNAIL_MAX_ERROR_RETRIES) return null;
	return Math.min(THUMBNAIL_MAX_BACKOFF_MS, THUMBNAIL_REFRESH_MS * 2 ** consecutiveErrors);
}

export function buildDeviceFrameHttpUrl(options: {
	readonly fresh?: boolean;
	readonly maxWidth?: number;
	readonly som?: boolean;
	readonly targetId: string;
	readonly tick: number;
}): string {
	const params = new URLSearchParams({
		fresh: options.fresh ? "1" : "0",
		maxWidth: String(options.maxWidth ?? 640),
		som: options.som ? "1" : "0",
		t: String(options.tick),
		targetId: options.targetId,
	});
	return `/api/plugins/${DEVICE_CONTROL_PLUGIN_ID}${DEVICE_FRAME_INGRESS_SUBPATH}?${params.toString()}`;
}

export function DeviceTargetCard(props: {
	readonly onOpenConsole: (target: DeviceTargetDescriptor) => void;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const toast = usePluginToast();
	const { target, onOpenConsole } = props;
	const canCaptureFrame = target.capabilities.includes("frame.capture");
	const [tick, setTick] = useState<number>(() => 1);
	const [frameLoaded, setFrameLoaded] = useState(false);
	const [frameError, setFrameError] = useState(false);
	const [consecutiveErrors, setConsecutiveErrors] = useState(0);
	const [manualFresh, setManualFresh] = useState(false);
	const [live, setLive] = useState(readLivePreference);
	const [previewRef, previewActive] = useActivelyVisible();
	const showLive = canCaptureFrame && live && previewActive;
	const toggleLive = () => {
		const next = !live;
		setLive(next);
		writeLivePreference(next);
	};

	useEffect(() => {
		setConsecutiveErrors(0);
		setFrameError(false);
		setFrameLoaded(false);
	}, [target.captureBackend, target.targetId]);

	useEffect(() => {
		if (!canCaptureFrame || showLive || !previewActive || typeof document === "undefined") return;
		if (!frameLoaded && !frameError) return;
		const delayMs = computeThumbnailRetryDelayMs(frameError ? consecutiveErrors : 0);
		if (delayMs === null) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const scheduleNext = (waitMs: number) => {
			timer = setTimeout(() => {
				if (document.visibilityState === "visible") {
					setManualFresh(false);
					setTick((prev) => prev + 1);
				} else {
					scheduleNext(waitMs);
				}
			}, waitMs);
		};
		scheduleNext(delayMs);
		return () => {
			if (timer !== undefined) clearTimeout(timer);
		};
	}, [canCaptureFrame, consecutiveErrors, frameError, frameLoaded, previewActive, showLive, tick]);

	const activeAppText =
		target.activeApp?.title ?? target.activeApp?.packageName ?? target.activeApp?.appId;
	const humanTakeoverActive =
		target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > Date.now();
	const frameUrl = canCaptureFrame
		? buildDeviceFrameHttpUrl({
				fresh: manualFresh,
				maxWidth: 960,
				som: false,
				targetId: target.targetId,
				tick,
			})
		: null;

	const triggerRefresh = () => {
		setConsecutiveErrors(0);
		setFrameError(false);
		setManualFresh(true);
		setTick((prev) => prev + 1);
	};

	return (
		<div className="grid gap-3 border-t border-border py-3 first:border-t-0 lg:grid-cols-[minmax(300px,3fr)_2fr]">
			<div
				ref={previewRef}
				className="relative overflow-hidden rounded-lg border border-border bg-sunk"
			>
				{showLive ? (
					<div
						className="relative aspect-video w-full cursor-pointer"
						role="button"
						tabIndex={0}
						aria-label={t.t("preview_open_console")}
						onClick={() => onOpenConsole(target)}
						onKeyDown={(event) => {
							if (event.key === "Enter" || event.key === " ") onOpenConsole(target);
						}}
					>
						<DeviceLiveViewer
							className="absolute inset-0"
							maxWidth={1_280}
							showControls={false}
							target={target}
						/>
					</div>
				) : canCaptureFrame && frameUrl !== null ? (
					<a
						className="relative block aspect-video w-full cursor-pointer overflow-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						href={`#target:${encodeURIComponent(target.targetId)}`}
						onClick={(event) => {
							event.preventDefault();
							onOpenConsole(target);
						}}
					>
						<img
							alt={target.label}
							className="size-full object-contain"
							decoding="async"
							loading="lazy"
							src={frameUrl}
							onError={() => {
								setFrameLoaded(false);
								setFrameError(true);
								setConsecutiveErrors((prev) => prev + 1);
							}}
							onLoad={() => {
								setConsecutiveErrors(0);
								setFrameError(false);
								setFrameLoaded(true);
							}}
						/>
						{!frameLoaded && !frameError ? (
							<div className="absolute inset-0 flex items-center justify-center bg-sunk px-2 text-center text-xs text-muted-foreground">
								{t.t("preview_loading")}
							</div>
						) : null}
						{frameError ? (
							<div className="absolute inset-0 flex items-center justify-center bg-sunk px-2 text-center text-xs text-warning">
								{t.t("preview_unavailable")}
							</div>
						) : null}
						<span className="absolute right-2 bottom-2 rounded-sm bg-primary px-1.5 py-0.5 font-mono text-xs text-primary-foreground tabular-nums">
							{target.resolution.width}x{target.resolution.height}
						</span>
					</a>
				) : (
					<div className="flex aspect-video w-full flex-col items-center justify-center gap-1.5 px-3 text-center text-xs text-muted-foreground">
						<Terminal aria-hidden="true" className="size-4" />
						<span>{t.t("preview_headless_notice")}</span>
					</div>
				)}
			</div>

			<div className="flex flex-col justify-between gap-2 text-xs">
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex min-w-0 flex-wrap items-center gap-1.5">
							{target.platform === "android" ? (
								<Smartphone aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" />
							) : (
								<Monitor aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" />
							)}
							<span className="truncate text-base font-medium text-ink">{target.label}</span>
							<code className="font-mono text-xs text-muted-foreground">({target.targetId})</code>
						</div>

						{canCaptureFrame ? (
							<div className="flex items-center gap-1">
								<IconButton
									icon={live ? <Video /> : <VideoOff />}
									label={live ? t.t("viewer_live_off") : t.t("viewer_live_on")}
									pressed={live}
									size="sm"
									onClick={toggleLive}
								/>
								<IconButton
									icon={<RefreshCw />}
									label={t.t("preview_refresh")}
									size="sm"
									onClick={triggerRefresh}
								/>
								<IconButton
									icon={<PictureInPicture2 />}
									label={t.t("viewer_float")}
									size="sm"
									onClick={() => openFloatingViewer(target)}
								/>
								<IconButton
									icon={<ExternalLink />}
									label={t.t("viewer_popout")}
									size="sm"
									onClick={() => {
										if (!openDeviceViewerPopup(target.targetId)) {
											toast.error(t.t("action_failed"), t.t("viewer_popup_blocked"));
										}
									}}
								/>
								<Button
									leadingIcon={<MonitorPlay />}
									size="sm"
									variant="secondary"
									onClick={() => onOpenConsole(target)}
								>
									{t.t("preview_open_console")}
								</Button>
							</div>
						) : null}
					</div>

					{activeAppText ? (
						<div className="truncate font-mono text-xs text-muted-foreground">{activeAppText}</div>
					) : null}

					<div className="flex flex-wrap items-center gap-1.5">
						{humanTakeoverActive ? (
							<StatusBadge label={t.t("preview_human_takeover_badge")} state="wait" />
						) : null}
						{target.autopilot?.active ? (
							<StatusBadge label={t.t("autopilot_active")} state="run" />
						) : null}
						{target.capabilities.map((cap) => (
							<Tag key={cap} mono>
								{cap}
							</Tag>
						))}
					</div>
				</div>
			</div>
		</div>
	);
}
