"use client";

import {
	STATUS_KEYS,
	StatusBadge,
	StatusIcon,
	Table,
	Tag,
	type TableColumn,
} from "@tsukaima/ui";
import {
	Inbox,
	ListChecks,
	MessageSquare,
	Settings,
	SquareTerminal,
	Users,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
	computeContrastRows,
	formatContrastRatio,
	type ComputedContrastRow,
} from "./gallery-contrast";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

interface TokenSwatch {
	readonly name: string;
	readonly cssVar: string;
	readonly className: string;
	readonly use: string;
}

const TOKEN_SWATCHES: readonly TokenSwatch[] = [
	{ name: "background", cssVar: "--paper", className: "bg-background", use: "Content" },
	{ name: "sidebar", cssVar: "--side", className: "bg-sidebar", use: "Sidebars, panels" },
	{ name: "rail", cssVar: "--rail", className: "bg-rail", use: "Rail" },
	{ name: "card", cssVar: "--card", className: "bg-card", use: "Containers, overlays" },
	{ name: "sunk", cssVar: "--sunk", className: "bg-sunk", use: "Code, wells, bands" },
	{ name: "hover", cssVar: "--hover", className: "bg-hover", use: "Hover fill, avatar" },
	{ name: "ink", cssVar: "--ink", className: "bg-ink", use: "Primary text" },
	{ name: "ink-soft", cssVar: "--ink-soft", className: "bg-ink-soft", use: "Secondary text" },
	{
		name: "muted-foreground",
		cssVar: "--muted-ink",
		className: "bg-muted-foreground",
		use: "Hints, times, meta",
	},
	{ name: "border", cssVar: "--line", className: "bg-border", use: "Dividers, borders" },
	{ name: "line2", cssVar: "--line2", className: "bg-line2", use: "Control borders" },
	{ name: "input", cssVar: "--field", className: "bg-input", use: "Input edges, switch off" },
	{ name: "accent-ink", cssVar: "--accent-ink", className: "bg-accent-ink", use: "Running, selected" },
	{ name: "accent-soft", cssVar: "--accent-soft", className: "bg-accent-soft", use: "Selected row" },
	{ name: "accent-line", cssVar: "--accent-line", className: "bg-accent-line", use: "Chip border" },
	{ name: "success", cssVar: "--ok", className: "bg-success", use: "Done, connected" },
	{ name: "success-soft", cssVar: "--ok-soft", className: "bg-success-soft", use: "Success tint" },
	{ name: "warning", cssVar: "--warn", className: "bg-warning", use: "Needs you, uncertain" },
	{ name: "warning-soft", cssVar: "--warn-soft", className: "bg-warning-soft", use: "Warning tint" },
	{ name: "destructive", cssVar: "--bad", className: "bg-destructive", use: "Failed, irreversible" },
	{
		name: "destructive-soft",
		cssVar: "--bad-soft",
		className: "bg-destructive-soft",
		use: "Danger tint",
	},
	{ name: "primary", cssVar: "--primary-fill", className: "bg-primary", use: "Primary button, toast" },
	{
		name: "primary-foreground",
		cssVar: "--primary-ink",
		className: "bg-primary-foreground",
		use: "Text on primary",
	},
	{ name: "chart-1", cssVar: "--chart-1", className: "bg-chart-1", use: "Series 1" },
	{ name: "chart-2", cssVar: "--chart-2", className: "bg-chart-2", use: "Series 2" },
	{ name: "chart-3", cssVar: "--chart-3", className: "bg-chart-3", use: "Series 3" },
	{ name: "chart-4", cssVar: "--chart-4", className: "bg-chart-4", use: "Series 4" },
	{ name: "chart-5", cssVar: "--chart-5", className: "bg-chart-5", use: "Series 5" },
];

function SwatchGrid({ title }: { readonly title: string }) {
	return (
		<div className="flex flex-col gap-3">
			<span className="text-sm font-medium text-ink">{title}</span>
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				{TOKEN_SWATCHES.map((swatch) => (
					<div key={swatch.name} className="flex items-start gap-2.5">
						<span
							aria-hidden="true"
							className={`size-8 shrink-0 rounded-md border border-border ${swatch.className}`}
						/>
						<div className="min-w-0">
							<div className="truncate font-mono text-xs font-medium text-ink">{swatch.name}</div>
							<div className="truncate text-xs text-muted-foreground">{swatch.use}</div>
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

export function TokensSection({ locale }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const lightRef = useRef<HTMLDivElement>(null);
	const darkRef = useRef<HTMLDivElement>(null);
	const [rows, setRows] = useState<ComputedContrastRow[]>([]);

	useEffect(() => {
		if (!lightRef.current || !darkRef.current) return;
		setRows(computeContrastRows(lightRef.current, darkRef.current));
	}, []);

	const columns: TableColumn<ComputedContrastRow>[] = [
		{
			id: "pair",
			header: t(m.gallery_contrast_pair),
			cell: (row) => (
				<div className="flex flex-col">
					<span className="font-mono text-xs text-ink">{row.label}</span>
					<span className="font-mono text-xs text-muted-foreground">
						{row.foregroundVar} / {row.backgroundVar}
					</span>
				</div>
			),
		},
		{
			id: "target",
			header: t(m.gallery_contrast_target),
			cell: (row) => (
				<span className="tabular-nums text-xs text-muted-foreground">
					{row.kind === "text" ? t(m.gallery_contrast_text_rule) : t(m.gallery_contrast_ui_rule)}
				</span>
			),
		},
		{
			id: "light",
			header: t(m.gallery_light_panel),
			align: "end",
			cell: (row) => {
				const pass = row.lightRatio !== null && row.lightRatio >= row.minRatio;
				return (
					<div className="inline-flex items-center gap-2">
						<span className="font-mono text-xs tabular-nums text-ink">
							{formatContrastRatio(row.lightRatio)}
						</span>
						<StatusBadge
							state={pass ? "ok" : "bad"}
							label={pass ? t(m.gallery_contrast_pass) : t(m.gallery_contrast_fail)}
						/>
					</div>
				);
			},
		},
		{
			id: "dark",
			header: t(m.gallery_dark_panel),
			align: "end",
			cell: (row) => {
				const pass = row.darkRatio !== null && row.darkRatio >= row.minRatio;
				return (
					<div className="inline-flex items-center gap-2">
						<span className="font-mono text-xs tabular-nums text-ink">
							{formatContrastRatio(row.darkRatio)}
						</span>
						<StatusBadge
							state={pass ? "ok" : "bad"}
							label={pass ? t(m.gallery_contrast_pass) : t(m.gallery_contrast_fail)}
						/>
					</div>
				);
			},
		},
	];

	return (
		<div className="flex flex-col gap-6">
			<div className="grid gap-4 lg:grid-cols-2">
				<div
					ref={lightRef}
					className="light rounded-xl border border-border bg-background p-4 text-ink"
				>
					<SwatchGrid title={m.gallery_light_panel(undefined, opts)} />
				</div>
				<div
					ref={darkRef}
					className="dark rounded-xl border border-border bg-background p-4 text-ink"
				>
					<SwatchGrid title={m.gallery_dark_panel(undefined, opts)} />
				</div>
			</div>
			<div className="flex flex-col gap-2">
				<h3 className="text-base font-semibold text-ink">{t(m.gallery_section_contrast)}</h3>
				<Table
					label={t(m.gallery_section_contrast)}
					columns={columns}
					rows={rows}
					rowKey={(row) => row.id}
				/>
			</div>
		</div>
	);
}

const TYPE_ROWS = [
	{
		size: "24 / 32",
		token: "text-2xl",
		className: "text-2xl font-semibold",
		sample: "07:30",
		use: "display",
	},
	{
		size: "20 / 28",
		token: "text-xl",
		className: "text-xl font-semibold",
		sample: "Morning weather brief",
		use: "Large page title, mobile list title",
	},
	{
		size: "16 / 24",
		token: "text-lg",
		className: "text-lg font-semibold",
		sample: "Weekend camping group",
		use: "Page, sidebar and dialog titles",
	},
	{
		size: "14 / 22",
		token: "text-base",
		className: "text-base font-normal",
		sample: "Checklist updated with fuel canisters and sleeping pads.",
		use: "Body, messages, settings labels",
	},
	{
		size: "13 / 20",
		token: "text-sm",
		className: "text-sm font-medium",
		sample: "4 steps done in 18s",
		use: "Buttons, lists, tables, controls",
	},
	{
		size: "12 / 18",
		token: "text-xs",
		className: "text-xs font-normal text-muted-foreground",
		sample: "Today 14:32 · Weekend camping group",
		use: "Time, hints, badges (minimum)",
	},
] as const;

export function TypeScaleSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="overflow-hidden rounded-xl border border-border bg-card">
			{TYPE_ROWS.map((row, index) => (
				<div
					key={row.token}
					className={`flex flex-wrap items-baseline justify-between gap-4 px-4 py-3 ${index < TYPE_ROWS.length - 1 ? "border-b border-border" : ""}`}
				>
					<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-4">
						<span className="w-20 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
							{row.size}
						</span>
						<Tag mono>{row.token}</Tag>
						<span className={`min-w-0 text-ink ${row.className}`}>{row.sample}</span>
					</div>
					<span className="text-xs text-muted-foreground">
						{row.use === "display" ? t(m.gallery_type_display_note) : row.use}
					</span>
				</div>
			))}
		</div>
	);
}

const SPACING_BARS = [
	{ label: "4", className: "w-1" },
	{ label: "8", className: "w-2" },
	{ label: "12", className: "w-3" },
	{ label: "16", className: "w-4" },
	{ label: "20", className: "w-5" },
	{ label: "24", className: "w-6" },
	{ label: "32", className: "w-8" },
	{ label: "48", className: "w-12" },
	{ label: "64", className: "w-16" },
] as const;

export function SizesSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="grid gap-4 md:grid-cols-2">
			<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
				<span className="text-sm font-medium text-ink">{t(m.gallery_sizes_heights)}</span>
				<div className="flex flex-wrap items-end gap-2">
					<div className="inline-flex h-7 items-center rounded-md border border-line2 bg-sunk px-2.5 text-xs tabular-nums text-ink">
						sm 28
					</div>
					<div className="inline-flex h-8 items-center rounded-md border border-line2 bg-sunk px-3 text-sm tabular-nums text-ink">
						md 32
					</div>
					<div className="inline-flex h-10 items-center rounded-md border border-line2 bg-sunk px-4 text-base tabular-nums text-ink">
						lg 40
					</div>
					<div className="inline-flex h-11 items-center rounded-md border border-line2 bg-sunk px-4 text-base tabular-nums text-ink">
						touch 44
					</div>
				</div>
			</div>
			<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
				<span className="text-sm font-medium text-ink">{t(m.gallery_sizes_radii)}</span>
				<div className="flex flex-wrap items-center gap-3">
					<div className="flex size-10 items-center justify-center rounded-sm border border-line2 bg-sunk font-mono text-xs text-ink">
						4
					</div>
					<div className="flex size-10 items-center justify-center rounded-md border border-line2 bg-sunk font-mono text-xs text-ink">
						6
					</div>
					<div className="flex size-10 items-center justify-center rounded-lg border border-line2 bg-sunk font-mono text-xs text-ink">
						8
					</div>
					<div className="flex size-12 items-center justify-center rounded-xl border border-line2 bg-sunk font-mono text-xs text-ink">
						10
					</div>
					<div className="flex size-12 items-center justify-center rounded-2xl border border-line2 bg-sunk font-mono text-xs text-ink">
						12
					</div>
					<div className="flex h-8 items-center justify-center rounded-full border border-line2 bg-sunk px-3 font-mono text-xs text-ink">
						full
					</div>
				</div>
			</div>
			<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
				<span className="text-sm font-medium text-ink">{t(m.gallery_sizes_spacing)}</span>
				<div className="flex flex-wrap items-end gap-3">
					{SPACING_BARS.map((bar) => (
						<div key={bar.label} className="flex flex-col items-center gap-1">
							<span className={`h-6 rounded-sm bg-accent-ink ${bar.className}`} />
							<span className="font-mono text-xs tabular-nums text-muted-foreground">
								{bar.label}
							</span>
						</div>
					))}
				</div>
			</div>
			<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
				<span className="text-sm font-medium text-ink">{t(m.gallery_sizes_icons)}</span>
				<div className="flex flex-wrap items-center gap-4 text-ink-soft">
					<Inbox className="size-3.5" aria-hidden="true" />
					<MessageSquare className="size-4" aria-hidden="true" />
					<SquareTerminal className="size-4" aria-hidden="true" />
					<ListChecks className="size-5" aria-hidden="true" />
					<Users className="size-5" aria-hidden="true" />
					<Settings className="size-6" aria-hidden="true" />
				</div>
			</div>
		</div>
	);
}

export function StatusVocabularySection({ locale }: GallerySectionProps) {
	const { m, opts } = useGalleryText(locale);
	return (
		<div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
			<div className="flex flex-wrap gap-2">
				{STATUS_KEYS.map((state) => (
					<StatusBadge key={state} state={state} />
				))}
			</div>
			<div className="flex flex-wrap items-center gap-4 border-t border-border pt-3">
				{STATUS_KEYS.map((state) => (
					<div key={state} className="inline-flex items-center gap-1.5">
						<StatusIcon state={state} size={16} />
						<span className="font-mono text-xs text-muted-foreground">{state}</span>
					</div>
				))}
			</div>
			<div className="flex flex-wrap gap-2 border-t border-border pt-3">
				<Tag>{m.gallery_demo_tag_person(undefined, opts)}</Tag>
				<Tag>{m.gallery_demo_tag_local(undefined, opts)}</Tag>
				<Tag mono>{m.gallery_demo_meta_items(undefined, opts)}</Tag>
			</div>
		</div>
	);
}
