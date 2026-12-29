"use client";

import type { DeviceActionStep } from "@tsukaima/contracts";
import {
	Button,
	IconButton,
	Input,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import {
	Camera,
	ChevronLeft,
	Circle,
	ExternalLink,
	Keyboard,
	Maximize2,
	PictureInPicture2,
	Send,
	Square,
} from "lucide-react";
import { useState } from "react";
import type { ConsoleStreamFps } from "./ui-console-protocol.ts";

export function DeviceStageToolbar(props: {
	readonly acting: boolean;
	readonly canCapture: boolean;
	readonly disabled?: boolean;
	readonly fps: ConsoleStreamFps;
	readonly fpsOptions: readonly ConsoleStreamFps[];
	readonly isAndroid: boolean;
	readonly onDispatchSteps: (steps: readonly DeviceActionStep[]) => void;
	readonly onFloat: () => void;
	readonly onFpsChange: (fps: ConsoleStreamFps) => void;
	readonly onFullscreen: () => void;
	readonly onPopout: () => void;
	readonly onScreenshot: () => void;
	readonly onSomChange: (checked: boolean) => void;
	readonly somOverlay: boolean;
	readonly takingOver: boolean;
}) {
	const t = usePluginI18n();
	const {
		acting,
		canCapture,
		disabled = false,
		fps,
		fpsOptions,
		isAndroid,
		onDispatchSteps,
		onFloat,
		onFpsChange,
		onFullscreen,
		onPopout,
		onScreenshot,
		onSomChange,
		somOverlay,
		takingOver,
	} = props;
	const [typeOpen, setTypeOpen] = useState(false);
	const [textInput, setTextInput] = useState("");
	const controlsDisabled = disabled || !takingOver || acting;

	const sendTypedText = () => {
		if (!takingOver || textInput.length === 0) return;
		const value = textInput;
		setTextInput("");
		onDispatchSteps([{ action: "type_text", kind: "keyboard", text: value }]);
		setTypeOpen(false);
	};

	const quickActions: readonly {
		readonly icon: React.ReactNode;
		readonly id: string;
		readonly label: string;
		readonly steps: readonly DeviceActionStep[];
	}[] = isAndroid
		? [
				{
					icon: <ChevronLeft />,
					id: "back",
					label: t.t("console_quick_back"),
					steps: [{ action: "back", kind: "system" }],
				},
				{
					icon: <Circle />,
					id: "home",
					label: t.t("console_quick_home"),
					steps: [{ action: "home", kind: "system" }],
				},
				{
					icon: <Square />,
					id: "recents",
					label: t.t("console_quick_recents"),
					steps: [{ action: "recents", kind: "system" }],
				},
			]
		: [
				{
					icon: <ChevronLeft />,
					id: "esc",
					label: t.t("console_quick_esc"),
					steps: [{ action: "press", key: "Escape", kind: "keyboard" }],
				},
				{
					icon: <Circle />,
					id: "super",
					label: t.t("console_quick_super"),
					steps: [{ action: "press", key: "Super_L", kind: "keyboard" }],
				},
				{
					icon: <Square />,
					id: "alttab",
					label: t.t("console_quick_alttab"),
					steps: [{ action: "hotkey", keys: ["Alt", "Tab"], kind: "keyboard" }],
				},
			];

	return (
		<div
			aria-label={t.t("toolbar_label")}
			className="flex h-14 shrink-0 items-center justify-between gap-3 overflow-x-auto border-t border-border bg-background px-4 sm:px-6"
			role="toolbar"
		>
			<div className="flex shrink-0 items-center gap-1 touch:gap-2">
				{quickActions.map((item) => (
					<IconButton
						key={item.id}
						disabled={controlsDisabled}
						icon={item.icon}
						label={item.label}
						size="md"
						onClick={() => onDispatchSteps(item.steps)}
					/>
				))}

				<Popover open={typeOpen} onOpenChange={setTypeOpen}>
					<PopoverTrigger
						render={
							<IconButton
								disabled={disabled || !takingOver}
								icon={<Keyboard />}
								label={t.t("toolbar_type_text")}
								size="md"
							/>
						}
					/>
					<PopoverContent align="start" side="top">
						<div className="flex w-72 flex-col gap-2">
							<form
								className="flex items-center gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									sendTypedText();
								}}
							>
								<Input
									aria-label={t.t("toolbar_type_text")}
									className="flex-1"
									disabled={controlsDisabled}
									placeholder={t.t("console_text_placeholder")}
									value={textInput}
									onValueChange={setTextInput}
								/>
								<Button
									disabled={controlsDisabled || textInput.length === 0}
									leadingIcon={<Send />}
									size="sm"
									type="submit"
									variant="primary"
								>
									{t.t("console_send_text")}
								</Button>
							</form>
							<div className="flex flex-wrap items-center gap-1">
								{(
									[
										["console_quick_enter", "Enter"],
										["console_quick_backspace", "BackSpace"],
										["console_quick_tab", "Tab"],
										...(isAndroid ? ([["console_quick_wake", "KEYCODE_WAKEUP"]] as const) : []),
									] as const
								).map(([labelKey, keyName]) => (
									<Button
										key={keyName}
										disabled={controlsDisabled}
										size="sm"
										variant="ghost"
										onClick={() =>
											onDispatchSteps([{ action: "press", key: keyName, kind: "keyboard" }])
										}
									>
										{t.t(labelKey)}
									</Button>
								))}
							</div>
						</div>
					</PopoverContent>
				</Popover>

				<IconButton
					disabled={disabled || !canCapture}
					icon={<Camera />}
					label={t.t("toolbar_screenshot")}
					size="md"
					onClick={onScreenshot}
				/>
			</div>

			<div className="flex shrink-0 items-center gap-3">
				<Select
					disabled={disabled || !canCapture}
					value={String(fps)}
					onValueChange={(next) => {
						const parsed = Number(next);
						if (fpsOptions.includes(parsed as ConsoleStreamFps)) {
							onFpsChange(parsed as ConsoleStreamFps);
						}
					}}
				>
					<SelectTrigger
						aria-label={t.t("viewer_fps")}
						size="sm"
						variant="chip"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{fpsOptions.map((rate) => (
							<SelectItem key={rate} value={String(rate)}>
								{t.t("inspector_fps_value", { fps: rate })}
							</SelectItem>
						))}
					</SelectContent>
				</Select>

				<div className="flex items-center gap-2 whitespace-nowrap text-sm text-muted-foreground">
					<span>{t.t("toolbar_show_controls")}</span>
					<Switch
						aria-label={t.t("toolbar_show_controls")}
						checked={somOverlay}
						disabled={disabled || !canCapture}
						onCheckedChange={onSomChange}
					/>
				</div>

				<div className="flex items-center gap-1 max-md:hidden">
					<IconButton
						disabled={disabled || !canCapture}
						icon={<PictureInPicture2 />}
						label={t.t("viewer_float")}
						size="md"
						onClick={onFloat}
					/>
					<IconButton
						disabled={disabled || !canCapture}
						icon={<ExternalLink />}
						label={t.t("viewer_popout")}
						size="md"
						onClick={onPopout}
					/>
				</div>

				<IconButton
					disabled={disabled || !canCapture}
					icon={<Maximize2 />}
					label={t.t("viewer_fullscreen")}
					size="md"
					onClick={onFullscreen}
				/>
			</div>
		</div>
	);
}
