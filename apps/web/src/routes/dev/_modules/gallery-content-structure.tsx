"use client";

import {
	Button,
	Chip,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	IconButton,
	ListRow,
	ListRowIconTile,
	PageHeader,
	PreferenceRow,
	SectionBand,
	SectionLabel,
	SelectionBar,
	SettingsGroup,
	SettingsMoreRow,
	SidebarHeader,
	Switch,
	Tag,
	Toolbar,
	ToolbarDivider,
	Tree,
	TreeGroup,
	TreeItem,
	TreeItemIndicator,
	TreeItemLabel,
} from "@tsukaima/ui";
import { Archive, CheckCheck, Copy, Download, Ellipsis, Inbox, MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

export function PageHeaderSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="overflow-hidden rounded-xl border border-border bg-card">
			<PageHeader
				title={t(m.gallery_demo_schedule_title)}
				meta={[t(m.gallery_demo_meta_today), t(m.gallery_demo_meta_items)]}
				back={{ label: t(m.gallery_action_back), onBack: () => {} }}
				actions={[
					{
						id: "edit",
						label: t(m.gallery_action_edit),
						icon: <Pencil />,
						onSelect: () => {},
					},
					{
						id: "duplicate",
						label: t(m.gallery_action_duplicate),
						icon: <Copy />,
						onSelect: () => {},
					},
					{
						id: "export",
						label: t(m.gallery_action_export),
						icon: <Download />,
						onSelect: () => {},
					},
					{
						id: "archive",
						label: t(m.gallery_action_archive),
						icon: <Archive />,
						onSelect: () => {},
					},
					{
						id: "delete",
						label: t(m.gallery_action_delete_item),
						icon: <Trash2 />,
						destructive: true,
						onSelect: () => {},
					},
					{
						id: "create",
						label: t(m.gallery_action_create_schedule),
						icon: <Plus />,
						primary: true,
						badge: 2,
						onSelect: () => {},
					},
				]}
			/>
		</div>
	);
}

export function ToolbarSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [showSelection, setShowSelection] = useState(false);
	const [active, setActive] = useState(true);
	return (
		<div className="flex flex-col gap-3">
			<div className="overflow-hidden rounded-xl border border-border bg-card">
				<Toolbar
					label={t(m.gallery_demo_toolbar_label)}
					leading={
						<>
							<Chip selected={active} onSelectedChange={setActive}>
								{t(m.gallery_demo_chip_camping)}
							</Chip>
							<ToolbarDivider />
							<Chip selected={false} onSelectedChange={() => {}}>
								{t(m.gallery_demo_chip_notes)}
							</Chip>
						</>
					}
					trailing={
						<Button
							size="sm"
							variant="secondary"
							onClick={() => setShowSelection((prev) => !prev)}
						>
							{t(m.gallery_action_show_selection)}
						</Button>
					}
				/>
			</div>
			<SelectionBar
				count={showSelection ? 3 : 0}
				label={t(m.gallery_demo_selection_label)}
				actions={[
					{
						id: "archive",
						label: t(m.gallery_action_archive),
						icon: <Archive />,
						run: () => setShowSelection(false),
					},
					{
						id: "read",
						label: t(m.gallery_action_mark_read),
						icon: <CheckCheck />,
						run: () => setShowSelection(false),
					},
					{
						id: "delete",
						label: t(m.gallery_action_delete_item),
						icon: <Trash2 />,
						destructive: true,
						run: () => setShowSelection(false),
					},
				]}
				onClear={() => setShowSelection(false)}
			/>
		</div>
	);
}

export function ListRowSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="overflow-hidden rounded-xl border border-border bg-card">
			<ul className="p-2">
				<ListRow
					variant="nav"
					selected
					leading={<Inbox className="size-4" />}
					title={t(m.gallery_demo_list_row_nav)}
					meta="4"
					render={<a href="#list-row" onClick={(event) => event.preventDefault()} />}
				/>
				<ListRow
					variant="item"
					leading={<ListRowIconTile icon={<MessageSquare className="size-4" />} />}
					title={t(m.gallery_demo_list_row_item_title)}
					description={t(m.gallery_demo_list_row_item_desc)}
					meta={t(m.gallery_demo_meta_today)}
					actions={<IconButton size="sm" label={t(m.gallery_action_more)} icon={<Ellipsis />} />}
					render={<a href="#list-row" onClick={(event) => event.preventDefault()} />}
				/>
			</ul>
			<div className="border-t border-border">
				<ListRow
					variant="page"
					leading={<ListRowIconTile icon={<Inbox className="size-4" />} />}
					title={t(m.gallery_demo_list_row_page_title)}
					description={t(m.gallery_demo_list_row_page_desc)}
					meta={t(m.gallery_demo_meta_tomorrow)}
					status={<Tag>{t(m.gallery_demo_tag_local)}</Tag>}
					render={<a href="#list-row" onClick={(event) => event.preventDefault()} />}
				/>
			</div>
		</div>
	);
}

export function SidebarHeaderSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="overflow-hidden rounded-xl border border-border bg-sidebar">
			<SidebarHeader
				title={t(m.gallery_demo_sidebar_title)}
				actions={<IconButton size="sm" label={t(m.gallery_action_add_tag)} icon={<Plus />} />}
			/>
			<SectionLabel count={2}>{t(m.gallery_demo_section_label)}</SectionLabel>
			<div className="px-3 pb-3 text-xs text-muted-foreground">
				{t(m.gallery_demo_list_row_item_title)}
			</div>
			<SectionBand count={3}>{t(m.gallery_demo_section_band)}</SectionBand>
		</div>
	);
}

export function PreferenceRowSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [autoFollow, setAutoFollow] = useState(true);
	const [resetCount, setResetCount] = useState(0);
	return (
		<SettingsGroup>
			<PreferenceRow
				label={t(m.gallery_demo_label_auto_follow)}
				hint={t(m.gallery_demo_hint_session)}
				modified={{
					text: t(m.gallery_demo_modified_text),
					onReset: () => setResetCount((prev) => prev + 1),
				}}
			>
				<Switch
					checked={autoFollow}
					onCheckedChange={setAutoFollow}
					aria-label={t(m.gallery_demo_label_auto_follow)}
				/>
			</PreferenceRow>
			<PreferenceRow
				label={t(m.gallery_demo_label_include_archived)}
				hint={t(m.gallery_demo_label_include_desc)}
			>
				<Tag mono>{String(resetCount)}</Tag>
			</PreferenceRow>
		</SettingsGroup>
	);
}

export function SettingsGroupSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [autoFollow, setAutoFollow] = useState(false);
	return (
		<SettingsGroup
			title={t(m.gallery_demo_settings_group_title)}
			description={t(m.gallery_demo_settings_group_desc)}
		>
			<PreferenceRow label={t(m.gallery_demo_label_auto_follow)}>
				<Switch
					checked={autoFollow}
					onCheckedChange={setAutoFollow}
					aria-label={t(m.gallery_demo_label_auto_follow)}
				/>
			</PreferenceRow>
			<SettingsMoreRow
				label={t(m.gallery_demo_settings_more_label)}
				count={4}
				modifiedCount={1}
			>
				<p className="text-sm text-muted-foreground">{t(m.gallery_demo_disclosure_body)}</p>
			</SettingsMoreRow>
		</SettingsGroup>
	);
}

export function DisclosureSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="rounded-xl border border-border bg-card p-4">
			<Disclosure defaultOpen>
				<DisclosureTrigger>{t(m.gallery_demo_disclosure_title)}</DisclosureTrigger>
				<DisclosurePanel className="pt-2 text-sm text-ink-soft">
					{t(m.gallery_demo_disclosure_body)}
				</DisclosurePanel>
			</Disclosure>
		</div>
	);
}

export function TreeSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="rounded-xl border border-border bg-card p-4">
			<Tree aria-label={t(m.gallery_demo_disclosure_title)} defaultExpanded={["group"]}>
				<TreeItem value="group">
					<TreeItemLabel className="px-2 py-1.5 text-sm font-medium text-ink hover:bg-hover">
						<TreeItemIndicator />
						<span>{t(m.gallery_demo_settings_group_title)}</span>
					</TreeItemLabel>
					<TreeGroup className="ps-6">
						<TreeItem value="child">
							<TreeItemLabel className="px-2 py-1.5 text-sm text-ink-soft hover:bg-hover">
								<span>{t(m.gallery_demo_disclosure_title)}</span>
							</TreeItemLabel>
						</TreeItem>
					</TreeGroup>
				</TreeItem>
			</Tree>
		</div>
	);
}
