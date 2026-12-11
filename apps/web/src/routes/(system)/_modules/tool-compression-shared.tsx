"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type {
	ToolCatalogEntry,
	ToolCompressionSpawnOutput,
	ToolCompressionStatus,
	ToolSourceKind,
} from "@tsukaima/contracts";
import { EditorialSwitch, PreferenceRow, cn } from "@tsukaima/ui";
import { useId, type ReactNode } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";

export type SourceFilter = "all" | ToolSourceKind;
export type StatusFilter = "all" | "needsCompression" | ToolCompressionStatus;
type BadgeTone = "neutral" | "warning" | "muted";

export const SOURCE_FILTERS: readonly SourceFilter[] = ["all", "mcp", "plugin", "builtin"];
export const STATUS_FILTERS: readonly StatusFilter[] = [
	"all",
	"needsCompression",
	"stale",
	"compressed",
	"uncompressed",
	"disabled",
];

export const SOURCE_LABEL: Record<ToolSourceKind, () => string> = {
	builtin: m.tools_compression_source_builtin,
	mcp: m.tools_compression_source_mcp,
	plugin: m.tools_compression_source_plugin,
};

export const SOURCE_FILTER_LABEL: Record<SourceFilter, () => string> = {
	...SOURCE_LABEL,
	all: m.tools_compression_source_all,
};

export const STATUS_LABEL: Record<ToolCompressionStatus, () => string> = {
	compressed: m.tools_compression_status_compressed,
	disabled: m.tools_compression_status_disabled,
	stale: m.tools_compression_status_stale,
	uncompressed: m.tools_compression_status_uncompressed,
};

export const STATUS_FILTER_LABEL: Record<StatusFilter, () => string> = {
	...STATUS_LABEL,
	all: m.tools_compression_status_all,
	needsCompression: m.tools_compression_status_needs_compression,
};

export const SURFACE_LABEL: Record<ToolCatalogEntry["surface"], () => string> = {
	both: m.tools_compression_surface_both,
	chat: m.tools_compression_surface_chat,
	coding: m.tools_compression_surface_coding,
};

/** Only the stale status is a warning; the other statuses stay neutral. */
export const STATUS_TONE: Record<ToolCompressionStatus, BadgeTone> = {
	compressed: "muted",
	disabled: "muted",
	stale: "warning",
	uncompressed: "neutral",
};

const BADGE_TONE_CLASS: Record<BadgeTone, string> = {
	muted: "text-faint",
	neutral: "text-muted-foreground",
	warning: "text-amber",
};

export const inputClass =
	"h-8 w-full rounded-md border border-line2 bg-card px-2.5 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const numberInputClass =
	"h-8 w-28 rounded-md border border-line2 bg-card px-2 text-end font-mono text-[13px] text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const textareaClass =
	"block w-full resize-y rounded-md border border-line2 bg-card p-3 text-[13px] leading-5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const sectionLabelClass = "text-xs font-medium text-muted-foreground";

const amountFormatter = new Intl.NumberFormat();

export function formatAmount(value: number): string {
	return amountFormatter.format(value);
}

export function formatDateOr(value: string | null, fallback: string): string {
	return value === null ? fallback : formatDateTime(value);
}

export function useToolInvalidation() {
	const queryClient = useQueryClient();
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.tools.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
		]);
	};
}

export function Badge({
	children,
	tone = "neutral",
}: {
	children: ReactNode;
	tone?: BadgeTone;
}) {
	return <span className={cn("text-xs", BADGE_TONE_CLASS[tone])}>{children}</span>;
}

export function SpawnNotice({ output }: { output: ToolCompressionSpawnOutput }) {
	return (
		<span>
			{m.tools_compression_spawned_count({ count: output.targetTools.length })}{" "}
			<Link
				className="font-medium text-accent-ink underline underline-offset-2"
				params={{ sessionId: output.sessionId }}
				to="/workspace/$sessionId"
			>
				{m.tools_compression_open_session()}
			</Link>
		</span>
	);
}

export function SwitchRow({
	checked,
	hint,
	label,
	onChange,
}: {
	checked: boolean;
	hint?: string;
	label: string;
	onChange: (checked: boolean) => void;
}) {
	const id = useId();
	const hintId = `${id}-hint`;
	return (
		<PreferenceRow
			{...(hint === undefined ? {} : { hint, hintId })}
			htmlFor={id}
			label={label}
		>
			<div className="flex justify-end">
				<EditorialSwitch
					{...(hint === undefined ? {} : { "aria-describedby": hintId })}
					checked={checked}
					id={id}
					onCheckedChange={onChange}
				/>
			</div>
		</PreferenceRow>
	);
}

export function NumberRow({
	hint,
	label,
	max,
	min,
	onChange,
	valid,
	value,
}: {
	hint: string;
	label: string;
	max: number;
	min: number;
	onChange: (value: number) => void;
	valid: boolean;
	value: number;
}) {
	const id = useId();
	return (
		<PreferenceRow hint={hint} hintId={`${id}-hint`} htmlFor={id} label={label}>
			<div className="flex justify-end">
				<input
					aria-describedby={`${id}-hint`}
					aria-invalid={!valid}
					className={numberInputClass}
					id={id}
					max={max}
					min={min}
					step={1}
					type="number"
					value={value}
					onChange={(event) => onChange(Number(event.target.value))}
				/>
			</div>
		</PreferenceRow>
	);
}
