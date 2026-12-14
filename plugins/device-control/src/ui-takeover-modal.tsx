"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { Button, Input, Switch, usePluginI18n } from "@tsukaima/sdk/ui";
import { Crosshair, Eye, Hand, RefreshCw, Send, Sparkles, Wifi, X } from "lucide-react";
import { useRef, useState } from "react";
import {
	clampNorm,
	computeNormalizedPoint,
	useTakeoverConsoleSession,
} from "./ui-takeover-session.tsx";

interface PointerDownRecord {
	readonly button: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly normX: number;
	readonly normY: number;
}

const DRAG_THRESHOLD_PX = 12;

export function DeviceTakeoverModal(props: {
	readonly onClose: () => void;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const { target, onClose } = props;

	const [interactive, setInteractive] = useState(true);
	const [somOverlay, setSomOverlay] = useState(false);
	const [fps, setFps] = useState<1 | 2 | 4>(2);
	const [hoverCoord, setHoverCoord] = useState<{ readonly x: number; readonly y: number } | null>(
		null,
	);
	const [lastClickCoord, setLastClickCoord] = useState<{
		readonly x: number;
		readonly y: number;
	} | null>(null);
	const [textInput, setTextInput] = useState("");
	const pointerDownRef = useRef<PointerDownRecord | null>(null);

	const { acting, dispatchSteps, frameSrc, meta, transportMode, triggerManualRefresh } =
		useTakeoverConsoleSession({
			fps,
			interactive,
			somOverlay,
			targetId: target.targetId,
		});

	const isAndroid = target.platform === "android";

	const handlePointerUp = (event: React.PointerEvent<HTMLImageElement>) => {
		const start = pointerDownRef.current;
		pointerDownRef.current = null;
		if (!interactive || start === null) return;
		const end = computeNormalizedPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
		);
		const distPx = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY);
		setLastClickCoord(end);

		if (start.button === 2) {
			void dispatchSteps([
				isAndroid
					? {
							action: "long_press",
							durationMs: 650,
							kind: "touch",
							x: start.normX,
							y: start.normY,
						}
					: { action: "right_click", kind: "pointer", x: start.normX, y: start.normY },
			]);
			return;
		}

		if (distPx >= DRAG_THRESHOLD_PX) {
			void dispatchSteps([
				isAndroid
					? {
							action: "swipe",
							durationMs: 260,
							kind: "touch",
							toX: end.x,
							toY: end.y,
							x: start.normX,
							y: start.normY,
						}
					: {
							action: "drag",
							durationMs: 260,
							kind: "pointer",
							toX: end.x,
							toY: end.y,
							x: start.normX,
							y: start.normY,
						},
			]);
			return;
		}

		void dispatchSteps([
			isAndroid
				? { action: "tap", kind: "touch", x: end.x, y: end.y }
				: { action: "click", kind: "pointer", x: end.x, y: end.y },
		]);
	};

	const sendTypedText = () => {
		if (!interactive || textInput.length === 0) return;
		const value = textInput;
		setTextInput("");
		void dispatchSteps([{ action: "type_text", kind: "keyboard", text: value }]);
	};

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 backdrop-blur-xs">
			<div className="flex max-h-[94vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
				<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
					<div>
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-semibold">{target.label}</span>
							<code className="font-mono text-xs text-muted-foreground">{target.targetId}</code>
							<span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px]">
								<Wifi className="size-3 text-primary" />
								{transportMode === "ws" ? t.t("console_stream_ws") : t.t("console_stream_rpc")}
							</span>
							{interactive ? (
								<span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
									<Hand className="size-3" />
									{t.t("preview_human_takeover_badge")}
								</span>
							) : (
								<span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
									<Eye className="size-3" />
									{t.t("console_view_only_badge")}
								</span>
							)}
						</div>
						<p className="mt-0.5 text-xs text-muted-foreground">{t.t("console_modal_subtitle")}</p>
					</div>

					<Button size="sm" variant="ghost" onClick={onClose}>
						<X className="size-4" />
						{t.t("console_close")}
					</Button>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-muted/30 px-4 py-2 text-xs">
					<div className="flex flex-wrap items-center gap-4">
						<label className="inline-flex items-center gap-2">
							<Switch checked={interactive} onCheckedChange={setInteractive} />
							<span className="font-medium">{t.t("console_takeover_toggle")}</span>
						</label>
						<label className="inline-flex items-center gap-2">
							<Switch checked={somOverlay} onCheckedChange={setSomOverlay} />
							<span className="inline-flex items-center gap-1">
								<Sparkles className="size-3.5 text-primary" />
								{t.t("console_som_toggle")}
							</span>
						</label>
					</div>

					<div className="flex items-center gap-1.5">
						{([1, 2, 4] as const).map((rate) => (
							<Button
								key={rate}
								size="sm"
								variant={fps === rate ? "secondary" : "ghost"}
								onClick={() => setFps(rate)}
							>
								{rate} fps
							</Button>
						))}
						<Button size="sm" variant="ghost" onClick={triggerManualRefresh}>
							<RefreshCw className="size-3.5" />
						</Button>
					</div>
				</div>

				<div className="relative flex min-h-[320px] flex-1 items-center justify-center overflow-auto bg-neutral-950 p-3">
					{frameSrc !== null ? (
						<div className="relative inline-block select-none">
							<img
								alt={target.label}
								className={`max-h-[60vh] max-w-full rounded border border-white/15 object-contain ${
									interactive ? "cursor-crosshair" : "cursor-default"
								}`}
								draggable={false}
								src={frameSrc}
								onContextMenu={(event) => {
									if (interactive) event.preventDefault();
								}}
								onDoubleClick={(event) => {
									if (!interactive || isAndroid) return;
									const pt = computeNormalizedPoint(
										event.clientX,
										event.clientY,
										event.currentTarget.getBoundingClientRect(),
									);
									void dispatchSteps([
										{ action: "double_click", kind: "pointer", x: pt.x, y: pt.y },
									]);
								}}
								onPointerDown={(event) => {
									if (!interactive) return;
									const pt = computeNormalizedPoint(
										event.clientX,
										event.clientY,
										event.currentTarget.getBoundingClientRect(),
									);
									pointerDownRef.current = {
										button: event.button,
										clientX: event.clientX,
										clientY: event.clientY,
										normX: pt.x,
										normY: pt.y,
									};
								}}
								onPointerLeave={() => setHoverCoord(null)}
								onPointerMove={(event) => {
									setHoverCoord(
										computeNormalizedPoint(
											event.clientX,
											event.clientY,
											event.currentTarget.getBoundingClientRect(),
										),
									);
								}}
								onPointerUp={handlePointerUp}
								onWheel={(event) => {
									if (!interactive) return;
									const pt = computeNormalizedPoint(
										event.clientX,
										event.clientY,
										event.currentTarget.getBoundingClientRect(),
									);
									if (isAndroid) {
										const delta = event.deltaY >= 0 ? -240 : 240;
										void dispatchSteps([
											{
												action: "swipe",
												durationMs: 220,
												kind: "touch",
												toX: pt.x,
												toY: clampNorm(pt.y + delta),
												x: pt.x,
												y: pt.y,
											},
										]);
									} else {
										void dispatchSteps([
											{
												action: "scroll",
												deltaY: Math.round(event.deltaY),
												kind: "pointer",
												x: pt.x,
												y: pt.y,
											},
										]);
									}
								}}
							/>
							{lastClickCoord !== null ? (
								<span
									className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-400 bg-amber-400/35"
									style={{
										left: `${lastClickCoord.x / 10}%`,
										top: `${lastClickCoord.y / 10}%`,
									}}
								/>
							) : null}
						</div>
					) : (
						<div className="px-4 text-center text-xs text-white/75">
							{meta?.frameUnavailableReason ?? t.t("preview_loading")}
						</div>
					)}
				</div>

				<div className="space-y-2.5 border-t border-border bg-muted/20 px-4 py-3 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
						<span>{t.t("console_pointer_hint")}</span>
						<span className="inline-flex items-center gap-2 font-mono">
							{hoverCoord !== null ? (
								<span className="inline-flex items-center gap-1 text-foreground">
									<Crosshair className="size-3" />({hoverCoord.x}, {hoverCoord.y})
								</span>
							) : null}
							{meta ? (
								<span>
									{meta.nativeResolution.width}x{meta.nativeResolution.height} · #{meta.seq}
									{meta.uiNodeCount > 0 ? ` · ${meta.uiNodeCount} refs` : ""}
								</span>
							) : null}
						</span>
					</div>

					<div className="flex flex-wrap items-center gap-2">
						<form
							className="flex min-w-[260px] flex-1 items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								sendTypedText();
							}}
						>
							<Input
								className="flex-1 text-xs"
								disabled={!interactive || acting}
								placeholder={t.t("console_text_placeholder")}
								value={textInput}
								onChange={setTextInput}
							/>
							<Button
								disabled={!interactive || acting || textInput.length === 0}
								size="sm"
								type="submit"
							>
								<Send className="size-3.5" />
								{t.t("console_send_text")}
							</Button>
						</form>

						{isAndroid ? (
							<>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() => void dispatchSteps([{ action: "back", kind: "system" }])}
								>
									{t.t("console_quick_back")}
								</Button>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() => void dispatchSteps([{ action: "home", kind: "system" }])}
								>
									{t.t("console_quick_home")}
								</Button>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() => void dispatchSteps([{ action: "recents", kind: "system" }])}
								>
									{t.t("console_quick_recents")}
								</Button>
								<Button
									disabled={!interactive}
									size="sm"
									variant="ghost"
									onClick={() =>
										void dispatchSteps([
											{ action: "press", key: "KEYCODE_WAKEUP", kind: "keyboard" },
										])
									}
								>
									{t.t("console_quick_wake")}
								</Button>
							</>
						) : (
							<>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() =>
										void dispatchSteps([{ action: "press", key: "Escape", kind: "keyboard" }])
									}
								>
									{t.t("console_quick_esc")}
								</Button>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() =>
										void dispatchSteps([{ action: "press", key: "Super_L", kind: "keyboard" }])
									}
								>
									{t.t("console_quick_super")}
								</Button>
								<Button
									disabled={!interactive}
									size="sm"
									variant="secondary"
									onClick={() =>
										void dispatchSteps([
											{ action: "hotkey", keys: ["Alt", "Tab"], kind: "keyboard" },
										])
									}
								>
									{t.t("console_quick_alttab")}
								</Button>
							</>
						)}

						<Button
							disabled={!interactive}
							size="sm"
							variant="ghost"
							onClick={() =>
								void dispatchSteps([{ action: "press", key: "Enter", kind: "keyboard" }])
							}
						>
							{t.t("console_quick_enter")}
						</Button>
						<Button
							disabled={!interactive}
							size="sm"
							variant="ghost"
							onClick={() =>
								void dispatchSteps([{ action: "press", key: "BackSpace", kind: "keyboard" }])
							}
						>
							{t.t("console_quick_backspace")}
						</Button>
						<Button
							disabled={!interactive}
							size="sm"
							variant="ghost"
							onClick={() =>
								void dispatchSteps([{ action: "press", key: "Tab", kind: "keyboard" }])
							}
						>
							{t.t("console_quick_tab")}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
