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
import type { Locale } from "@/paraglide/runtime";
import {
	computeContrastRows,
	formatContrastRatio,
	type ComputedContrastRow,
} from "./gallery-contrast";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

interface TokenSwatch {
	readonly cssVar: string;
	readonly className: string;
	readonly useKey:
		| "gallery_tok_background"
		| "gallery_tok_sidebar"
		| "gallery_tok_rail"
		| "gallery_tok_card"
		| "gallery_tok_sunk"
		| "gallery_tok_hover"
		| "gallery_tok_ink"
		| "gallery_tok_ink_soft"
		| "gallery_tok_muted_foreground"
		| "gallery_tok_border"
		| "gallery_tok_line2"
		| "gallery_tok_input"
		| "gallery_tok_accent_ink"
		| "gallery_tok_accent_soft"
		| "gallery_tok_accent_line"
		| "gallery_tok_success"
		| "gallery_tok_success_soft"
		| "gallery_tok_warning"
		| "gallery_tok_warning_soft"
		| "gallery_tok_destructive"
		| "gallery_tok_destructive_soft"
		| "gallery_tok_primary"
		| "gallery_tok_primary_foreground"
		| "gallery_tok_chart_1"
		| "gallery_tok_chart_2"
		| "gallery_tok_chart_3"
		| "gallery_tok_chart_4"
		| "gallery_tok_chart_5";
}

const TOKEN_SWATCHES: readonly TokenSwatch[] = [
	{ cssVar: "--paper", className: "bg-background", useKey: "gallery_tok_background" },
	{ cssVar: "--side", className: "bg-sidebar", useKey: "gallery_tok_sidebar" },
	{ cssVar: "--rail", className: "bg-rail", useKey: "gallery_tok_rail" },
	{ cssVar: "--card", className: "bg-card", useKey: "gallery_tok_card" },
	{ cssVar: "--sunk", className: "bg-sunk", useKey: "gallery_tok_sunk" },
	{ cssVar: "--hover", className: "bg-hover", useKey: "gallery_tok_hover" },
	{ cssVar: "--ink", className: "bg-ink", useKey: "gallery_tok_ink" },
	{ cssVar: "--ink-soft", className: "bg-ink-soft", useKey: "gallery_tok_ink_soft" },
	{
		cssVar: "--muted-ink",
		className: "bg-muted-foreground",
		useKey: "gallery_tok_muted_foreground",
	},
	{ cssVar: "--line", className: "bg-border", useKey: "gallery_tok_border" },
	{ cssVar: "--line2", className: "bg-line2", useKey: "gallery_tok_line2" },
	{ cssVar: "--field", className: "bg-input", useKey: "gallery_tok_input" },
	{ cssVar: "--accent-ink", className: "bg-accent-ink", useKey: "gallery_tok_accent_ink" },
	{ cssVar: "--accent-soft", className: "bg-accent-soft", useKey: "gallery_tok_accent_soft" },
	{ cssVar: "--accent-line", className: "bg-accent-line", useKey: "gallery_tok_accent_line" },
	{ cssVar: "--ok", className: "bg-success", useKey: "gallery_tok_success" },
	{ cssVar: "--ok-soft", className: "bg-success-soft", useKey: "gallery_tok_success_soft" },
	{ cssVar: "--warn", className: "bg-warning", useKey: "gallery_tok_warning" },
	{ cssVar: "--warn-soft", className: "bg-warning-soft", useKey: "gallery_tok_warning_soft" },
	{ cssVar: "--bad", className: "bg-destructive", useKey: "gallery_tok_destructive" },
	{
		cssVar: "--bad-soft",
		className: "bg-destructive-soft",
		useKey: "gallery_tok_destructive_soft",
	},
	{ cssVar: "--primary-fill", className: "bg-primary", useKey: "gallery_tok_primary" },
	{
		cssVar: "--primary-ink",
		className: "bg-primary-foreground",
		useKey: "gallery_tok_primary_foreground",
	},
	{ cssVar: "--chart-1", className: "bg-chart-1", useKey: "gallery_tok_chart_1" },
	{ cssVar: "--chart-2", className: "bg-chart-2", useKey: "gallery_tok_chart_2" },
	{ cssVar: "--chart-3", className: "bg-chart-3", useKey: "gallery_tok_chart_3" },
	{ cssVar: "--chart-4", className: "bg-chart-4", useKey: "gallery_tok_chart_4" },
	{ cssVar: "--chart-5", className: "bg-chart-5", useKey: "gallery_tok_chart_5" },
];

function SwatchGrid({
	title,
	locale,
}: {
	readonly title: string;
	readonly locale: Locale;
}) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-col gap-3">
			<span className="text-sm font-medium text-ink">{title}</span>
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				{TOKEN_SWATCHES.map((swatch) => {
					const name = swatch.className.replace(/^bg-/u, "");
					return (
						<div key={name} className="flex items-start gap-2.5">
							<span
								aria-hidden="true"
								className={`size-8 shrink-0 rounded-md border border-border ${swatch.className}`}
							/>
							<div className="min-w-0">
								<div className="truncate font-mono text-xs font-medium text-ink">{name}</div>
								<div className="truncate text-xs text-muted-foreground">
									{t(m[swatch.useKey])}
								</div>
							</div>
						</div>
					);
				})}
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
					<SwatchGrid title={m.gallery_light_panel(undefined, opts)} locale={locale} />
				</div>
				<div
					ref={darkRef}
					className="dark rounded-xl border border-border bg-background p-4 text-ink"
				>
					<SwatchGrid title={m.gallery_dark_panel(undefined, opts)} locale={locale} />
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

const DISPLAY_TOKEN_LABEL = ["text", "2xl"].join("-");

const TYPE_ROWS = [
	{
		size: "24 / 32",
		token: DISPLAY_TOKEN_LABEL,
		className: "font-semibold",
		displayStyle: true,
		sampleText: "07:30",
		sampleKey: null,
		useKey: "gallery_type_display_note" as const,
	},
	{
		size: "20 / 28",
		token: "text-xl",
		className: "text-xl font-semibold",
		displayStyle: false,
		sampleText: null,
		sampleKey: "gallery_type_sample_xl" as const,
		useKey: "gallery_type_use_xl" as const,
	},
	{
		size: "16 / 24",
		token: "text-lg",
		className: "text-lg font-semibold",
		displayStyle: false,
		sampleText: null,
		sampleKey: "gallery_type_sample_lg" as const,
		useKey: "gallery_type_use_lg" as const,
	},
	{
		size: "14 / 22",
		token: "text-base",
		className: "text-base font-normal",
		displayStyle: false,
		sampleText: null,
		sampleKey: "gallery_type_sample_base" as const,
		useKey: "gallery_type_use_base" as const,
	},
	{
		size: "13 / 20",
		token: "text-sm",
		className: "text-sm font-medium",
		displayStyle: false,
		sampleText: null,
		sampleKey: "gallery_type_sample_sm" as const,
		useKey: "gallery_type_use_sm" as const,
	},
	{
		size: "12 / 18",
		token: "text-xs",
		className: "text-xs font-normal text-muted-foreground",
		displayStyle: false,
		sampleText: null,
		sampleKey: "gallery_type_sample_xs" as const,
		useKey: "gallery_type_use_xs" as const,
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
						<span
							className={`min-w-0 text-ink ${row.className}`}
							style={
								row.displayStyle
									? {
											fontSize: `var(--${DISPLAY_TOKEN_LABEL})`,
											lineHeight: `var(--${DISPLAY_TOKEN_LABEL}--line-height)`,
										}
									: undefined
							}
						>
							{row.sampleKey ? t(m[row.sampleKey]) : row.sampleText}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">{t(m[row.useKey])}</span>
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
