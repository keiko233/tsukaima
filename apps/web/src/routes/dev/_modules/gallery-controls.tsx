"use client";

import {
	Checkbox,
	Chip,
	Field,
	Input,
	NumberInput,
	RadioGroup,
	SegmentedControl,
	Select,
	SelectContent,
	SelectEmpty,
	SelectGroup,
	SelectGroupLabel,
	SelectItem,
	SelectList,
	SelectSearch,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
	Textarea,
} from "@tsukaima/ui";
import { Search, Sparkles } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

const MODEL_OPTIONS = [
	{ value: "alpha-fast", label: "Alpha Fast", group: "Primary" },
	{ value: "alpha-pro", label: "Alpha Pro", group: "Primary" },
	{ value: "beta-mini", label: "Beta Mini", group: "Secondary" },
	{ value: "beta-reasoning", label: "Beta Reasoning", group: "Secondary" },
	{ value: "gamma-vision", label: "Gamma Vision", group: "Secondary" },
	{ value: "gamma-audio", label: "Gamma Audio", group: "Secondary" },
	{ value: "delta-code", label: "Delta Code", group: "Specialized" },
	{ value: "delta-sql", label: "Delta SQL", group: "Specialized" },
	{ value: "epsilon-long", label: "Epsilon Long Context", group: "Specialized" },
	{ value: "zeta-edge", label: "Zeta Edge", group: "Local" },
	{ value: "eta-draft", label: "Eta Draft", group: "Local" },
	{ value: "theta-eval", label: "Theta Eval", group: "Local" },
	{ value: "iota-compact", label: "Iota Compact", group: "Local" },
] as const;

export function FieldSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [name, setName] = useState("");
	return (
		<div className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-2">
			<Field
				label={t(m.gallery_demo_label_session_name)}
				hint={t(m.gallery_demo_hint_session)}
				required
			>
				<Input
					value={name}
					onValueChange={setName}
					placeholder={t(m.gallery_demo_placeholder_name)}
				/>
			</Field>
			<Field
				label={t(m.gallery_demo_label_session_name)}
				error={t(m.gallery_demo_error_required)}
				required
			>
				<Input
					value=""
					onValueChange={() => {}}
					invalid
					placeholder={t(m.gallery_demo_placeholder_name)}
				/>
			</Field>
		</div>
	);
}

export function InputSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [search, setSearch] = useState("");
	const [text, setText] = useState("Weekend camping checklist");
	return (
		<div className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-2">
			<Field label={t(m.gallery_demo_label_search)}>
				<Input
					type="search"
					leadingIcon={<Search />}
					value={search}
					onValueChange={setSearch}
					placeholder={t(m.gallery_demo_placeholder_search)}
				/>
			</Field>
			<Field label={t(m.gallery_state_default)}>
				<Input value={text} onValueChange={setText} suffix="UTF-8" />
			</Field>
			<Field label={t(m.gallery_state_mono)}>
				<Input mono defaultValue="https://example.invalid/rpc" />
			</Field>
			<Field label={t(m.gallery_state_invalid)} error={t(m.gallery_demo_error_required)}>
				<Input invalid defaultValue="" placeholder={t(m.gallery_demo_placeholder_name)} />
			</Field>
			<Field label={t(m.gallery_state_readonly)}>
				<Input readOnly defaultValue="preset-default-v2" />
			</Field>
			<Field label={t(m.gallery_state_disabled)}>
				<Input disabled defaultValue="Disabled value" />
			</Field>
			<div className="flex flex-col gap-2 md:col-span-2">
				<span className="text-xs text-muted-foreground">sm / md / lg</span>
				<div className="flex flex-wrap items-center gap-3">
					<Input size="sm" aria-label="sm input" defaultValue="sm 28" className="w-36" />
					<Input size="md" aria-label="md input" defaultValue="md 32" className="w-36" />
					<Input size="lg" aria-label="lg input" defaultValue="lg 40" className="w-36" />
				</div>
			</div>
		</div>
	);
}

export function TextareaSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-2">
			<Field label={t(m.gallery_demo_label_notes)}>
				<Textarea placeholder={t(m.gallery_demo_placeholder_notes)} />
			</Field>
			<Field label={t(m.gallery_state_auto_grow)}>
				<Textarea
					autoGrow={{ maxRows: 5 }}
					defaultValue={t(m.gallery_demo_schedule_desc)}
				/>
			</Field>
			<Field label={t(m.gallery_state_invalid)} error={t(m.gallery_demo_error_required)}>
				<Textarea invalid defaultValue="" />
			</Field>
			<Field label={t(m.gallery_state_disabled)}>
				<Textarea disabled mono defaultValue='{"mode": "synthetic"}' />
			</Field>
		</div>
	);
}

export function NumberInputSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [seconds, setSeconds] = useState(60);
	const invalid = Number.isNaN(seconds) || seconds < 10 || seconds > 300;
	return (
		<div className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-3">
			<Field
				label={t(m.gallery_demo_label_interval)}
				error={invalid ? t(m.gallery_demo_error_range) : undefined}
			>
				<NumberInput
					value={seconds}
					onValueChange={setSeconds}
					unit={t(m.gallery_demo_unit_seconds)}
					min={10}
					max={300}
					invalid={invalid}
				/>
			</Field>
			<Field label={t(m.gallery_state_empty)}>
				<NumberInput
					value={Number.NaN}
					onValueChange={() => {}}
					unit={t(m.gallery_demo_unit_seconds)}
					invalid
				/>
			</Field>
			<Field label={t(m.gallery_state_disabled)}>
				<NumberInput
					value={30}
					onValueChange={() => {}}
					unit={t(m.gallery_demo_unit_seconds)}
					disabled
				/>
			</Field>
		</div>
	);
}

export function SelectSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [simple, setSimple] = useState<string>("alpha-fast");
	const [chipVal, setChipVal] = useState<string>("all");
	const [combo, setCombo] = useState<string>("alpha-pro");
	const [comboQuery, setComboQuery] = useState("");
	const filteredModels = MODEL_OPTIONS.filter((opt) =>
		opt.label.toLowerCase().includes(comboQuery.trim().toLowerCase()),
	);

	return (
		<div className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-2">
			<Field label={t(m.gallery_demo_label_model)}>
				<Select value={simple} onValueChange={setSimple}>
					<SelectTrigger placeholder={t(m.gallery_demo_placeholder_model)} />
					<SelectContent>
						<SelectList>
							<SelectGroup>
								<SelectGroupLabel>Primary</SelectGroupLabel>
								<SelectItem value="alpha-fast">Alpha Fast</SelectItem>
								<SelectItem value="alpha-pro">Alpha Pro</SelectItem>
							</SelectGroup>
							<SelectSeparator />
							<SelectGroup>
								<SelectGroupLabel>Secondary</SelectGroupLabel>
								<SelectItem value="beta-mini">Beta Mini</SelectItem>
								<SelectItem value="gamma-vision" disabled>
									Gamma Vision
								</SelectItem>
							</SelectGroup>
						</SelectList>
					</SelectContent>
				</Select>
			</Field>

			<Field label={`${t(m.gallery_demo_label_model)} (Combobox)`}>
				<Select value={combo} onValueChange={setCombo}>
					<SelectTrigger
						placeholder={t(m.gallery_demo_placeholder_model)}
						data-testid="gallery-combobox-trigger"
					/>
					<SelectContent>
						<SelectSearch
							value={comboQuery}
							onChange={(event) => setComboQuery(event.target.value)}
						/>
						<SelectList>
							{filteredModels.length === 0 ? (
								<SelectEmpty />
							) : (
								filteredModels.map((item) => (
									<SelectItem key={item.value} value={item.value}>
										{item.label}
									</SelectItem>
								))
							)}
						</SelectList>
					</SelectContent>
				</Select>
			</Field>

			<div className="flex flex-wrap items-center gap-3 md:col-span-2">
				<Select value={chipVal} onValueChange={setChipVal}>
					<SelectTrigger
						variant="chip"
						aria-label={t(m.gallery_demo_label_filter)}
					>
						<span>
							{t(m.gallery_demo_label_filter)}: <SelectValue />
						</span>
					</SelectTrigger>
					<SelectContent>
						<SelectList>
							<SelectItem value="all">All</SelectItem>
							<SelectItem value="active">Active</SelectItem>
							<SelectItem value="archived">Archived</SelectItem>
						</SelectList>
					</SelectContent>
				</Select>

				<Select value={null} disabled>
					<SelectTrigger
						placeholder={t(m.gallery_state_disabled)}
						aria-label={t(m.gallery_state_disabled)}
					/>
					<SelectContent>
						<SelectList>
							<SelectItem value="none">None</SelectItem>
						</SelectList>
					</SelectContent>
				</Select>
			</div>
		</div>
	);
}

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
