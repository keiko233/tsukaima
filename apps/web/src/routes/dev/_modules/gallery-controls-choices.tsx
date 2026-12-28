"use client";

import {
	Checkbox,
	Chip,
	RadioGroup,
	SegmentedControl,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@tsukaima/ui";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

export function SwitchSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [checked, setChecked] = useState(true);
	const [off, setOff] = useState(false);
	return (
		<div className="flex flex-wrap items-center gap-6 rounded-xl border border-border bg-card p-4">
			<Switch
				checked={checked}
				onCheckedChange={setChecked}
				label={t(m.gallery_demo_label_auto_follow)}
			/>
			<Switch
				checked={off}
				onCheckedChange={setOff}
				label={t(m.gallery_state_default)}
			/>
			<Switch
				checked={true}
				onCheckedChange={() => {}}
				loading
				label={t(m.gallery_state_loading)}
			/>
			<Switch
				checked={false}
				onCheckedChange={() => {}}
				disabled
				label={t(m.gallery_state_disabled)}
			/>
		</div>
	);
}

export function CheckboxSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [a, setA] = useState(true);
	const [b, setB] = useState(false);
	const [indet, setIndet] = useState(true);
	return (
		<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
			<Checkbox
				checked={a}
				onCheckedChange={setA}
				label={t(m.gallery_demo_label_include_archived)}
				description={t(m.gallery_demo_label_include_desc)}
			/>
			<Checkbox
				checked={b}
				onCheckedChange={(next) => {
					setB(next);
					setIndet(false);
				}}
				indeterminate={indet}
				label="Indeterminate selection"
			/>
			<Checkbox
				checked={false}
				onCheckedChange={() => {}}
				disabled
				label={t(m.gallery_state_disabled)}
			/>
		</div>
	);
}

export function RadioGroupSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [mode, setMode] = useState("batch");
	return (
		<div className="rounded-xl border border-border bg-card p-4">
			<RadioGroup
				aria-label={t(m.gallery_demo_label_reply_mode)}
				value={mode}
				onValueChange={setMode}
				options={[
					{
						value: "immediate",
						label: t(m.gallery_demo_radio_immediate),
						description: t(m.gallery_demo_radio_immediate_desc),
					},
					{
						value: "batch",
						label: t(m.gallery_demo_radio_batch),
						description: t(m.gallery_demo_radio_batch_desc),
					},
					{
						value: "manual",
						label: t(m.gallery_demo_radio_manual),
						description: t(m.gallery_demo_radio_manual_desc),
						disabled: true,
					},
				]}
			/>
		</div>
	);
}

export function SegmentedControlSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [density, setDensity] = useState("standard");
	const [sizeSm, setSizeSm] = useState("standard");
	const options = [
		{ value: "brief", label: t(m.gallery_demo_seg_brief) },
		{ value: "standard", label: t(m.gallery_demo_seg_standard) },
		{ value: "detailed", label: t(m.gallery_demo_seg_detailed) },
	];
	return (
		<div className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-card p-4">
			<SegmentedControl
				aria-label={t(m.gallery_demo_label_density)}
				value={density}
				onValueChange={setDensity}
				options={options}
			/>
			<SegmentedControl
				aria-label={`${t(m.gallery_demo_label_density)} (sm)`}
				size="sm"
				value={sizeSm}
				onValueChange={setSizeSm}
				options={options}
			/>
			<SegmentedControl
				aria-label={t(m.gallery_state_disabled)}
				disabled
				value="brief"
				onValueChange={() => {}}
				options={options}
			/>
		</div>
	);
}

export function TabsSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="rounded-xl border border-border bg-card p-4">
			<Tabs defaultValue="overview">
				<TabsList>
					<TabsTrigger value="overview">{t(m.gallery_demo_tab_overview)}</TabsTrigger>
					<TabsTrigger value="changes" count={3}>
						{t(m.gallery_demo_tab_changes)}
					</TabsTrigger>
					<TabsTrigger value="history">{t(m.gallery_demo_tab_history)}</TabsTrigger>
					<TabsTrigger value="locked" disabled>
						{t(m.gallery_state_disabled)}
					</TabsTrigger>
				</TabsList>
				<TabsContent value="overview" className="pt-3 text-sm text-ink-soft">
					{t(m.gallery_demo_schedule_desc)}
				</TabsContent>
				<TabsContent value="changes" className="pt-3 text-sm text-ink-soft">
					{t(m.gallery_demo_save_bar_affects)}
				</TabsContent>
				<TabsContent value="history" className="pt-3 text-sm text-ink-soft">
					{t(m.gallery_demo_ledger_summary)}
				</TabsContent>
			</Tabs>
		</div>
	);
}

export function ChipSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [selected, setSelected] = useState(true);
	const [tags, setTags] = useState([
		t(m.gallery_demo_chip_camping),
		t(m.gallery_demo_chip_urgent),
		t(m.gallery_demo_chip_notes),
	]);
	return (
		<div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-4">
			<Chip
				selected={selected}
				onSelectedChange={setSelected}
				icon={<Sparkles />}
				count={12}
			>
				{t(m.gallery_demo_chip_audio)}
			</Chip>
			<Chip selected={false} onSelectedChange={() => {}} count={4}>
				{t(m.gallery_demo_chip_notes)}
			</Chip>
			<Chip disabled>{t(m.gallery_state_disabled)}</Chip>
			{tags.map((tag) => (
				<Chip
					key={tag}
					onRemove={() => setTags((prev) => prev.filter((item) => item !== tag))}
				>
					{tag}
				</Chip>
			))}
		</div>
	);
}
