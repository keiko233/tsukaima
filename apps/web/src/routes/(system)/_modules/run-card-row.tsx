"use client";

import { useId } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	PreferenceRow,
} from "@tsukaima/ui";
import { RUN_CARD_DEFAULTS, setRunCardDefault, useRunCardDefault } from "@/lib/run-card-preference";
import type { RunCardDefault } from "@/lib/run-card-preference";
import { m } from "@/paraglide/messages";

function runCardLabel(value: RunCardDefault): string {
	switch (value) {
		case "expanded":
			return m.settings_run_card_expanded();
		case "current":
			return m.settings_run_card_current();
		case "collapsed":
			return m.settings_run_card_collapsed();
	}
}

/** Ignores values outside the known set so a stray select event can never store garbage. */
export function changeRunCardDefault(value: string): void {
	const next = RUN_CARD_DEFAULTS.find((option) => option === value);
	if (next !== undefined) setRunCardDefault(next);
}

export function RunCardRow() {
	const id = useId();
	const value = useRunCardDefault();
	return (
		<PreferenceRow htmlFor={id} label={m.settings_run_card_label()}>
			<Select value={value} onValueChange={changeRunCardDefault}>
				<SelectTrigger id={id} className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{RUN_CARD_DEFAULTS.map((option) => (
						<SelectItem key={option} value={option}>
							{runCardLabel(option)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</PreferenceRow>
	);
}
