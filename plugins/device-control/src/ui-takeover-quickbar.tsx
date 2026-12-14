"use client";

import type { DeviceActionStep } from "@tsukaima/contracts";
import { Button, Input, usePluginI18n } from "@tsukaima/sdk/ui";
import { Send } from "lucide-react";
import { useState } from "react";

export function DeviceTakeoverQuickBar(props: {
	readonly acting: boolean;
	readonly interactive: boolean;
	readonly isAndroid: boolean;
	readonly onDispatchSteps: (steps: readonly DeviceActionStep[]) => void;
}) {
	const t = usePluginI18n();
	const { acting, interactive, isAndroid, onDispatchSteps } = props;
	const [textInput, setTextInput] = useState("");

	const sendTypedText = () => {
		if (!interactive || textInput.length === 0) return;
		const value = textInput;
		setTextInput("");
		onDispatchSteps([{ action: "type_text", kind: "keyboard", text: value }]);
	};

	const quickKeys: readonly {
		readonly label: string;
		readonly steps: readonly DeviceActionStep[];
		readonly variant: "secondary" | "ghost";
	}[] = isAndroid
		? [
				{
					label: t.t("console_quick_back"),
					steps: [{ action: "back", kind: "system" }],
					variant: "secondary",
				},
				{
					label: t.t("console_quick_home"),
					steps: [{ action: "home", kind: "system" }],
					variant: "secondary",
				},
				{
					label: t.t("console_quick_recents"),
					steps: [{ action: "recents", kind: "system" }],
					variant: "secondary",
				},
				{
					label: t.t("console_quick_wake"),
					steps: [{ action: "press", key: "KEYCODE_WAKEUP", kind: "keyboard" }],
					variant: "ghost",
				},
			]
		: [
				{
					label: t.t("console_quick_esc"),
					steps: [{ action: "press", key: "Escape", kind: "keyboard" }],
					variant: "secondary",
				},
				{
					label: t.t("console_quick_super"),
					steps: [{ action: "press", key: "Super_L", kind: "keyboard" }],
					variant: "secondary",
				},
				{
					label: t.t("console_quick_alttab"),
					steps: [{ action: "hotkey", keys: ["Alt", "Tab"], kind: "keyboard" }],
					variant: "secondary",
				},
			];

	return (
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
				<Button disabled={!interactive || acting || textInput.length === 0} size="sm" type="submit">
					<Send className="size-3.5" />
					{t.t("console_send_text")}
				</Button>
			</form>

			{quickKeys.map((item) => (
				<Button
					key={item.label}
					disabled={!interactive}
					size="sm"
					variant={item.variant}
					onClick={() => onDispatchSteps(item.steps)}
				>
					{item.label}
				</Button>
			))}

			{(
				[
					["console_quick_enter", "Enter"],
					["console_quick_backspace", "BackSpace"],
					["console_quick_tab", "Tab"],
				] as const
			).map(([labelKey, keyName]) => (
				<Button
					key={keyName}
					disabled={!interactive}
					size="sm"
					variant="ghost"
					onClick={() => onDispatchSteps([{ action: "press", key: keyName, kind: "keyboard" }])}
				>
					{t.t(labelKey)}
				</Button>
			))}
		</div>
	);
}
