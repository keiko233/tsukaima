"use client";

import {
	Field,
	Input,
	NumberInput,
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
	Textarea,
} from "@tsukaima/ui";
import { Search } from "lucide-react";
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
					<SelectTrigger variant="chip" aria-label={t(m.gallery_demo_label_filter)}>
						<span>
							{t(m.gallery_demo_label_filter)}
							{t(m.gallery_demo_filter_colon)}
							<SelectValue />
						</span>
					</SelectTrigger>
					<SelectContent>
						<SelectList>
							<SelectItem value="all">{t(m.gallery_demo_filter_all)}</SelectItem>
							<SelectItem value="active">{t(m.gallery_demo_filter_active)}</SelectItem>
							<SelectItem value="archived">{t(m.gallery_demo_filter_archived)}</SelectItem>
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
