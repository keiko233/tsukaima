"use client";

import {
	Avatar,
	Banner,
	Button,
	CodeBlock,
	EmptyState,
	ErrorState,
	Kbd,
	KeyValue,
	Meter,
	Resizable,
	ResizableHandle,
	ResizablePanel,
	RunLedger,
	SegmentedControl,
	Skeleton,
	Spinner,
	StatusBadge,
	Table,
	Tag,
	type LedgerDensity,
	type LedgerStep,
	type TableColumn,
} from "@tsukaima/ui";
import { CalendarClock, Plus } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

interface SampleModelRow {
	readonly id: string;
	readonly name: string;
	readonly context: string;
	readonly state: "on" | "wait" | "bad";
}

const SAMPLE_MODELS: readonly SampleModelRow[] = [
	{ id: "m1", name: "Alpha Fast", context: "128k", state: "on" },
	{ id: "m2", name: "Alpha Pro", context: "200k", state: "wait" },
	{ id: "m3", name: "Beta Legacy", context: "32k", state: "bad" },
];

export function TableSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [selected, setSelected] = useState<string>("m1");
	const columns: TableColumn<SampleModelRow>[] = [
		{
			id: "name",
			header: t(m.gallery_demo_table_col_name),
			cell: (row) => <span className="font-medium text-ink">{row.name}</span>,
		},
		{
			id: "context",
			header: t(m.gallery_demo_table_col_context),
			align: "end",
			cell: (row) => <span className="tabular-nums">{row.context}</span>,
		},
		{
			id: "status",
			header: t(m.gallery_demo_table_col_status),
			align: "end",
			cell: (row) => <StatusBadge state={row.state} />,
		},
	];
	return (
		<Table
			label="Sample models"
			columns={columns}
			rows={SAMPLE_MODELS}
			rowKey={(row) => row.id}
			selectedKey={selected}
			onRowActivate={(row) => setSelected(row.id)}
		/>
	);
}

export function RunLedgerSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [density, setDensity] = useState<LedgerDensity>("standard");
	const steps: LedgerStep[] = [
		{ id: "s1", state: "ok", title: t(m.gallery_demo_ledger_step_1), meta: "2s" },
		{
			id: "s2",
			state: "ok",
			title: t(m.gallery_demo_ledger_diff_title),
			meta: "5s",
			outputKind: "diff",
			output: (
				<CodeBlock
					code={"- timeoutSeconds: 30\n+ timeoutSeconds: 60"}
					label="policy.diff"
				/>
			),
		},
		{
			id: "s3",
			state: "bad",
			title: t(m.gallery_demo_ledger_step_3),
			meta: "9s",
			detail: t(m.gallery_demo_ledger_step_3_detail),
			outputKind: "failure",
			output: <CodeBlock code='error: policy_denied ("inline_images")' label="error.log" />,
		},
		{
			id: "s4",
			state: "ok",
			title: t(m.gallery_demo_ledger_step_2),
			meta: "1s",
			outputKind: "raw",
			output: <CodeBlock code='{"tempC": 18, "windKph": 12}' label="raw.json" />,
		},
		{ id: "s5", state: "wait", title: t(m.gallery_demo_ledger_step_5), meta: "3m" },
		{ id: "s6", state: "run", title: t(m.gallery_demo_ledger_step_4), meta: "0:24" },
	];

	return (
		<div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<span className="text-xs text-muted-foreground">{t(m.gallery_demo_label_density)}</span>
				<SegmentedControl
					size="sm"
					aria-label={t(m.gallery_demo_label_density)}
					value={density}
					onValueChange={(value) => setDensity(value as LedgerDensity)}
					options={[
						{ value: "brief", label: t(m.gallery_demo_seg_brief) },
						{ value: "standard", label: t(m.gallery_demo_seg_standard) },
						{ value: "detailed", label: t(m.gallery_demo_seg_detailed) },
					]}
				/>
			</div>
			<RunLedger
				label={t(m.gallery_demo_ledger_summary)}
				steps={steps}
				density={density}
			/>
			<RunLedger
				label={t(m.gallery_demo_ledger_summary)}
				steps={steps.slice(0, 3)}
				density={density}
				collapsible={{
					summary: t(m.gallery_demo_ledger_summary),
					elapsed: "18s",
					defaultOpen: false,
				}}
			/>
		</div>
	);
}

export function MeterSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-4">
			<Meter label={t(m.gallery_demo_meter_context)} value={62} max={100} />
			<Meter label={t(m.gallery_demo_meter_context)} value={88} max={100} tone="warning" />
			<Meter
				label={t(m.gallery_demo_meter_storage)}
				kind="level"
				segments={[
					{ id: "c1", label: "Messages", value: 40, tone: 1 },
					{ id: "c2", label: "Tools", value: 22, tone: 2 },
					{ id: "c3", label: "Persona", value: 14, tone: 3 },
					{ id: "c4", label: "Memories", value: 10, tone: 4 },
					{ id: "c5", label: "Other", value: 6, tone: 5 },
				]}
			/>
		</div>
	);
}

export function KeyValueSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="rounded-xl border border-border bg-card p-4">
			<KeyValue
				items={[
					{ id: "provider", label: t(m.gallery_demo_kv_provider), value: "Alpha Cloud" },
					{
						id: "endpoint",
						label: t(m.gallery_demo_kv_endpoint),
						value: "https://example.invalid/v1",
						mono: true,
					},
					{ id: "updated", label: t(m.gallery_demo_kv_updated), value: t(m.gallery_demo_meta_today) },
				]}
			/>
		</div>
	);
}

export function EmptyStateSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="rounded-xl border border-border bg-card">
			<EmptyState
				icon={<CalendarClock />}
				title={t(m.gallery_demo_schedule_empty_title)}
				description={t(m.gallery_demo_schedule_empty_desc)}
				action={
					<Button variant="primary" leadingIcon={<Plus />}>
						{t(m.gallery_action_create_schedule)}
					</Button>
				}
			/>
		</div>
	);
}

export function ErrorStateSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-col gap-3">
			<div className="overflow-hidden rounded-xl border border-border bg-card">
				<ErrorState
					variant="row"
					title={t(m.gallery_demo_partial_error_title)}
					description={t(m.gallery_demo_error_remote)}
					onRetry={() => {}}
				/>
			</div>
			<div className="rounded-xl border border-border bg-card">
				<ErrorState
					variant="block"
					title={t(m.gallery_demo_partial_error_title)}
					description={t(m.gallery_demo_error_remote)}
					onRetry={() => {}}
				/>
			</div>
		</div>
	);
}

export function BannerSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-col gap-3">
			<Banner tone="info" title={t(m.gallery_demo_banner_info_title)}>
				{t(m.gallery_demo_banner_info_body)}
			</Banner>
			<Banner
				tone="warning"
				variant="bar"
				title={t(m.gallery_demo_disconnected_title)}
				action={
					<Button size="sm" variant="secondary">
						{t(m.gallery_action_retry_now)}
					</Button>
				}
			/>
			<Banner
				tone="danger"
				title={t(m.gallery_demo_banner_danger_title)}
				action={
					<Button size="sm" variant="secondary">
						{t(m.gallery_action_retry_now)}
					</Button>
				}
			>
				{t(m.gallery_demo_banner_danger_body)}
			</Banner>
		</div>
	);
}

export function SkeletonSection(_props: GallerySectionProps) {
	return (
		<div className="grid gap-4 md:grid-cols-2">
			<div className="rounded-xl border border-border bg-card p-4">
				<Skeleton variant="rows" count={3} delayMs={0} />
			</div>
			<div className="rounded-xl border border-border bg-card p-4">
				<Skeleton variant="text" count={3} delayMs={0} />
			</div>
		</div>
	);
}

export function SpinnerSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-wrap items-center gap-6 rounded-xl border border-border bg-card p-4">
			<Spinner size={14} label={t(m.gallery_demo_saving)} showLabel />
			<Spinner size={16} label={t(m.gallery_state_loading)} showLabel />
			<Spinner size={16} label={t(m.gallery_state_loading)} />
		</div>
	);
}

export function KbdSection(_props: GallerySectionProps) {
	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Kbd keys="Ctrl K" />
			<Kbd keys="Ctrl S" />
			<Kbd keys="Ctrl `" />
			<Kbd keys="Esc" />
			<Kbd keys="Enter" />
		</div>
	);
}

export function TagSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-4">
			<Tag>{t(m.gallery_demo_tag_person)}</Tag>
			<Tag>{t(m.gallery_demo_tag_local)}</Tag>
			<Tag mono>{t(m.gallery_demo_meta_items)}</Tag>
			<Tag mono>v2</Tag>
		</div>
	);
}

export function AvatarSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Avatar name={t(m.gallery_demo_avatar_alice)} size={24} />
			<Avatar name={t(m.gallery_demo_avatar_alice)} size={28} />
			<Avatar name={t(m.gallery_demo_avatar_alice)} size={32} />
			<Avatar name={t(m.gallery_demo_avatar_alice)} size={40} />
			<Avatar name={t(m.gallery_demo_avatar_alice)} size={48} />
			<Avatar name={t(m.gallery_demo_avatar_ops)} size={32} shape="square" />
			<Avatar name="Tsukaima" size={32} assistant />
		</div>
	);
}

export function CodeBlockSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const sampleJson = `{
  "schedule": "morning-brief",
  "intervalSeconds": 300,
  "enabled": true
}`;
	return <CodeBlock label={t(m.gallery_demo_code_label)} code={sampleJson} copyable />;
}

export function ResizableSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="overflow-hidden rounded-xl border border-border bg-card">
			<Resizable className="h-28 w-full">
				<ResizablePanel
					defaultSize={50}
					minSize={25}
					className="flex items-center justify-center bg-sidebar p-3 text-xs text-ink-soft"
				>
					{t(m.gallery_demo_resizable_left)}
				</ResizablePanel>
				<ResizableHandle
					aria-label={t(m.gallery_demo_resizable_hint)}
					className="w-[5px] cursor-col-resize bg-border outline-none hover:bg-line2 focus-visible:bg-accent-ink"
				/>
				<ResizablePanel
					defaultSize={50}
					minSize={25}
					className="flex items-center justify-center bg-background p-3 text-xs text-ink-soft"
				>
					{t(m.gallery_demo_resizable_right)}
				</ResizablePanel>
			</Resizable>
		</div>
	);
}
