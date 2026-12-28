"use client";

import { Button, IconButton, Table, TextLink, type ButtonVariant, type TableColumn } from "@tsukaima/ui";
import { ArrowUpRight, Copy, Ellipsis, Pin, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

const BUTTON_VARIANTS: readonly ButtonVariant[] = [
	"primary",
	"secondary",
	"ghost",
	"accent",
	"danger",
];

interface VariantRow {
	readonly id: string;
	readonly label: string;
	readonly mode: "default" | "loading" | "disabled";
}

export function ButtonSection({ locale }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [clicks, setClicks] = useState(0);

	const rows: VariantRow[] = [
		{ id: "default", label: t(m.gallery_state_default), mode: "default" },
		{ id: "loading", label: t(m.gallery_state_loading), mode: "loading" },
		{ id: "disabled", label: t(m.gallery_state_disabled), mode: "disabled" },
	];

	const columns: TableColumn<VariantRow>[] = [
		{
			id: "state",
			header: "",
			cell: (row) => <span className="text-xs text-muted-foreground">{row.label}</span>,
		},
		...BUTTON_VARIANTS.map((variant) => ({
			id: variant,
			header: variant,
			cell: (row: VariantRow) => (
				<Button
					variant={variant}
					loading={row.mode === "loading"}
					disabled={row.mode === "disabled"}
					onClick={() => setClicks((prev) => prev + 1)}
				>
					{t(m.gallery_action_save)}
				</Button>
			),
		})),
	];

	return (
		<div className="flex flex-col gap-4">
			<p className="text-xs text-muted-foreground">{t(m.gallery_state_hover_focus_note)}</p>
			<Table
				label="Button matrix"
				columns={columns}
				rows={rows}
				rowKey={(row) => row.id}
			/>
			<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
				<span className="font-mono text-xs text-muted-foreground">danger + filled</span>
				<Button variant="danger" filled leadingIcon={<Trash2 />}>
					{t(m.gallery_action_delete_session)}
				</Button>
				<Button variant="danger" filled loading leadingIcon={<Trash2 />}>
					{t(m.gallery_action_delete_session)}
				</Button>
				<Button variant="danger" filled disabled leadingIcon={<Trash2 />}>
					{t(m.gallery_action_delete_session)}
				</Button>
			</div>
			<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
				<Button size="sm" leadingIcon={<Plus />}>
					sm 28
				</Button>
				<Button size="md" leadingIcon={<Plus />}>
					md 32
				</Button>
				<Button size="lg" variant="primary" leadingIcon={<Plus />}>
					lg 40
				</Button>
				<Button
					variant="secondary"
					trailingIcon={<ArrowUpRight />}
					onClick={() => setClicks((prev) => prev + 1)}
				>
					{m.gallery_demo_save_count({ count: String(clicks) }, opts)}
				</Button>
			</div>
			<div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
				<span className="text-xs font-medium text-muted-foreground">
					{t(m.gallery_state_long_text)}
				</span>
				<div className="max-w-sm">
					<Button fullWidth variant="secondary">
						<span className="truncate">{t(m.gallery_demo_long_text)}</span>
					</Button>
				</div>
			</div>
		</div>
	);
}

export function IconButtonSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [pinned, setPinned] = useState(false);

	return (
		<div className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-card p-4">
			<div className="flex items-center gap-2">
				<IconButton size="sm" label={t(m.gallery_action_more)} icon={<Ellipsis />} />
				<IconButton size="md" label={t(m.gallery_action_more)} icon={<Ellipsis />} />
				<IconButton size="lg" label={t(m.gallery_action_more)} icon={<Ellipsis />} />
			</div>
			<div className="h-6 w-px bg-border" aria-hidden="true" />
			<div className="flex items-center gap-2">
				<IconButton
					label={t(m.gallery_action_pin)}
					icon={<Pin />}
					pressed={pinned}
					onClick={() => setPinned((prev) => !prev)}
				/>
				<IconButton
					label={t(m.gallery_action_delete_item)}
					icon={<Trash2 />}
					disabled
				/>
				<IconButton
					label={t(m.gallery_action_copy)}
					icon={<Copy />}
					loading
				/>
			</div>
		</div>
	);
}

export function TextLinkSection({ locale }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [last, setLast] = useState("");
	return (
		<div className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-card p-4">
			<TextLink onClick={() => setLast(t(m.gallery_action_view_decision))}>
				{t(m.gallery_action_view_decision)}
			</TextLink>
			<TextLink
				leadingIcon={<Copy />}
				onClick={() => setLast(t(m.gallery_action_copy))}
			>
				{t(m.gallery_action_copy)}
			</TextLink>
			<TextLink disabled>{t(m.gallery_state_disabled)}</TextLink>
			<TextLink
				render={<a href="#button" />}
			>
				#button
			</TextLink>
			{last ? (
				<span className="text-xs text-muted-foreground">
					{m.gallery_demo_last_action({ action: last }, opts)}
				</span>
			) : null}
		</div>
	);
}
