"use client";

import {
	Meter as UiMeter,
	MeterIndicator,
	MeterLabel,
	MeterTrack,
	MeterValue,
} from "@ui-sdk/react/meter";
import {
	Progress,
	ProgressIndicator,
	ProgressLabel,
	ProgressTrack,
	ProgressValue,
} from "@ui-sdk/react/progress";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export type MeterSegmentTone = 1 | 2 | 3 | 4 | 5;

export interface MeterSegment {
	id: string;
	label: string;
	value: number;
	formattedValue?: ReactNode;
	tone: MeterSegmentTone;
}

export interface MeterProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
	label: string;
	/** Hide the meter's own visible label row when a heading above already states it. */
	hideLabel?: boolean;
	/** Legend layout for segmented meters. */
	legendLayout?: "inline" | "rows";
	/** Omit for unknown/indeterminate progress (no bar fill). */
	value?: number;
	max?: number;
	tone?: "accent" | "warning";
	segments?: readonly MeterSegment[];
	size?: 4 | 6 | 8;
	/** Uses @ui-sdk/react/progress when "progress" or indeterminate; "meter" for levels (C-MTR-02). */
	kind?: "level" | "progress";
	/** Optional visible text value next to the label; defaults to formatted percentage/count. */
	valueText?: ReactNode;
}

const SIZE_CLASS: Record<4 | 6 | 8, string> = {
	4: "h-1",
	6: "h-1.5",
	8: "h-2",
};

const SEGMENT_TONE_CLASS: Record<MeterSegmentTone, string> = {
	1: "bg-chart-1",
	2: "bg-chart-2",
	3: "bg-chart-3",
	4: "bg-chart-4",
	5: "bg-chart-5",
};

export function Meter({
	label,
	hideLabel = false,
	legendLayout = "inline",
	value,
	max = 100,
	tone = "accent",
	segments,
	size = 6,
	kind,
	valueText,
	className,
	...rest
}: MeterProps) {
	const safeMax = max > 0 ? max : 100;
	const fillClass = tone === "warning" ? "bg-warning" : "bg-accent-ink";
	const trackClass = cn(
		"flex w-full overflow-hidden rounded-full bg-border",
		SIZE_CLASS[size],
	);

	if (segments && segments.length > 0) {
		const total = segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0);
		const levelValue = value ?? total;
		return (
			<div {...rest} className={cn("flex flex-col gap-2", className)}>
				<UiMeter value={levelValue} min={0} max={safeMax} className="flex flex-col gap-1.5">
					<div
						className={cn(
							"flex items-baseline justify-between gap-2 text-xs",
							hideLabel && "sr-only",
						)}
					>
						<MeterLabel className="text-muted-foreground">{label}</MeterLabel>
						<MeterValue className="text-muted-foreground tabular-nums">
							{valueText !== undefined ? valueText : undefined}
						</MeterValue>
					</div>
					<MeterTrack className={cn(trackClass, "gap-px")}>
						{segments.map((segment) => {
							const pct = Math.min(100, Math.max(0, (Math.max(0, segment.value) / safeMax) * 100));
							return (
								<span
									key={segment.id}
									aria-hidden="true"
									style={{ width: `${pct}%` }}
									className={cn("h-full shrink-0", SEGMENT_TONE_CLASS[segment.tone])}
								/>
							);
						})}
					</MeterTrack>
				</UiMeter>
				<ul
					className={cn(
						"text-xs text-muted-foreground",
						legendLayout === "rows"
							? "flex flex-col gap-1.5"
							: "flex flex-wrap items-center gap-x-4 gap-y-1",
					)}
				>
					{segments.map((segment) => (
						<li
							key={segment.id}
							className={cn(
								"flex items-center gap-1.5",
								legendLayout === "rows" ? "w-full justify-between" : "inline-flex",
							)}
						>
							<span className="inline-flex min-w-0 items-center gap-1.5">
								<span
									aria-hidden="true"
									className={cn("size-2 shrink-0 rounded-xs", SEGMENT_TONE_CLASS[segment.tone])}
								/>
								<span className="truncate">{segment.label}</span>
							</span>
							<span className="shrink-0 text-ink-soft tabular-nums">
								{segment.formattedValue ?? segment.value}
							</span>
						</li>
					))}
				</ul>
			</div>
		);
	}

	const isProgress = kind === "progress" || value === undefined;
	if (isProgress) {
		return (
			<div {...rest} className={cn("flex flex-col", className)}>
				<Progress
					value={value ?? null}
					min={0}
					max={safeMax}
					className="flex flex-col gap-1.5"
				>
					<div className="flex items-baseline justify-between gap-2 text-xs">
						<ProgressLabel className="text-muted-foreground">{label}</ProgressLabel>
						{value !== undefined || valueText !== undefined ? (
							<ProgressValue className="text-muted-foreground tabular-nums">
								{valueText !== undefined ? valueText : undefined}
							</ProgressValue>
						) : null}
					</div>
					<ProgressTrack className={trackClass}>
						{value !== undefined ? (
							<ProgressIndicator
								className={cn("h-full rounded-full transition-[width] duration-120", fillClass)}
							/>
						) : null}
					</ProgressTrack>
				</Progress>
			</div>
		);
	}

	return (
		<div {...rest} className={cn("flex flex-col", className)}>
			<UiMeter value={value} min={0} max={safeMax} className="flex flex-col gap-1.5">
				<div className="flex items-baseline justify-between gap-2 text-xs">
					<MeterLabel className="text-muted-foreground">{label}</MeterLabel>
					<MeterValue className="text-muted-foreground tabular-nums">
						{valueText !== undefined ? valueText : undefined}
					</MeterValue>
				</div>
				<MeterTrack className={trackClass}>
					<MeterIndicator
						className={cn("h-full rounded-full transition-[width] duration-120", fillClass)}
					/>
				</MeterTrack>
			</UiMeter>
		</div>
	);
}
