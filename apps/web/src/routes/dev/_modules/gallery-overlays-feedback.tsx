"use client";

import {
	Button,
	CommandPalette,
	Field,
	IconButton,
	Input,
	Menu,
	MenuContent,
	MenuGroup,
	MenuGroupLabel,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	Popover,
	PopoverClose,
	PopoverContent,
	PopoverDescription,
	PopoverTitle,
	PopoverTrigger,
	SaveBar,
	Switch,
	Tooltip,
	useToast,
	type PaletteItem,
} from "@tsukaima/ui";
import {
	CalendarClock,
	Copy,
	Download,
	Ellipsis,
	FolderOpen,
	Image,
	Info,
	MessageSquare,
	Pencil,
	Settings,
	Terminal,
	Trash2,
	Users,
} from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

export function PopoverSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [onlyActive, setOnlyActive] = useState(true);
	return (
		<div className="flex items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Popover
				open={openKey === "popover"}
				onOpenChange={(next) => onOpenKeyChange(next ? "popover" : undefined)}
			>
				<PopoverTrigger
					render={<Button variant="secondary">{t(m.gallery_action_open_popover)}</Button>}
				/>
				<PopoverContent>
					<PopoverTitle>{t(m.gallery_demo_popover_title)}</PopoverTitle>
					<PopoverDescription>{t(m.gallery_demo_popover_desc)}</PopoverDescription>
					<div className="mt-3 flex flex-col gap-3">
						<Switch
							checked={onlyActive}
							onCheckedChange={setOnlyActive}
							label={t(m.gallery_demo_label_auto_follow)}
						/>
						<PopoverClose
							render={
								<Button size="sm" variant="secondary">
									{t(m.gallery_action_save)}
								</Button>
							}
						/>
					</div>
				</PopoverContent>
			</Popover>
		</div>
	);
}

export function MenuSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [selected, setSelected] = useState("");
	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Menu
				open={openKey === "menu"}
				onOpenChange={(next) => onOpenKeyChange(next ? "menu" : undefined)}
			>
				<MenuTrigger
					render={
						<Button variant="secondary" trailingIcon={<Ellipsis />}>
							{t(m.gallery_action_open_menu)}
						</Button>
					}
				/>
				<MenuContent>
					<MenuGroup>
						<MenuGroupLabel>{t(m.gallery_demo_settings_group_title)}</MenuGroupLabel>
						<MenuItem
							icon={<Pencil />}
							shortcut="E"
							onSelect={() => setSelected(t(m.gallery_action_edit))}
						>
							{t(m.gallery_action_edit)}
						</MenuItem>
						<MenuItem
							icon={<Copy />}
							onSelect={() => setSelected(t(m.gallery_action_duplicate))}
						>
							{t(m.gallery_action_duplicate)}
						</MenuItem>
						<MenuItem
							icon={<Download />}
							onSelect={() => setSelected(t(m.gallery_action_export))}
						>
							{t(m.gallery_action_export)}
						</MenuItem>
					</MenuGroup>
					<MenuSeparator />
					<MenuItem
						icon={<Trash2 />}
						destructive
						onSelect={() => setSelected(t(m.gallery_action_delete_item))}
					>
						{t(m.gallery_action_delete_item)}
					</MenuItem>
				</MenuContent>
			</Menu>
			{selected ? (
				<span className="text-xs text-muted-foreground">
					{m.gallery_demo_last_action({ action: selected }, opts)}
				</span>
			) : null}
		</div>
	);
}

export function TooltipSection({ locale }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-card p-4">
			<IconButton label={t(m.gallery_demo_tooltip_text)} icon={<Info />} />
			<Tooltip content={t(m.gallery_demo_tooltip_text)} delay={150} side="right">
				<Button variant="secondary">{t(m.gallery_action_focus_tooltip)}</Button>
			</Tooltip>
		</div>
	);
}

export function ToastSection({ locale }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const toast = useToast();
	const [undoCount, setUndoCount] = useState(0);

	return (
		<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="secondary"
					onClick={() =>
						toast.show({
							title: t(m.gallery_demo_toast_forgot),
							undo: () => {
								setUndoCount((prev) => prev + 1);
							},
						})
					}
				>
					{t(m.gallery_action_show_undo_toast)}
				</Button>
				<Button
					variant="secondary"
					onClick={() => toast.success(t(m.gallery_demo_toast_saved))}
				>
					{t(m.gallery_action_show_success_toast)}
				</Button>
				<Button
					variant="secondary"
					onClick={() => toast.error(t(m.gallery_demo_toast_error))}
				>
					{t(m.gallery_action_show_error_toast)}
				</Button>
				<Button
					variant="secondary"
					onClick={() => toast.info(t(m.gallery_demo_toast_info))}
				>
					{t(m.gallery_action_show_info_toast)}
				</Button>
				<Button
					variant="secondary"
					onClick={() => {
						const id = toast.loading(t(m.gallery_demo_toast_loading));
						window.setTimeout(() => {
							toast.update(id, { status: "success", title: t(m.gallery_demo_toast_saved) });
						}, 1500);
					}}
				>
					{t(m.gallery_action_show_loading_toast)}
				</Button>
			</div>
			<span className="text-xs tabular-nums text-muted-foreground">
				{m.gallery_demo_undo_count({ count: String(undoCount) }, opts)}
			</span>
		</div>
	);
}

export function SaveBarSection({ locale }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const toast = useToast();
	const [dirty, setDirty] = useState(true);
	const [invalid, setInvalid] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveCount, setSaveCount] = useState(0);

	return (
		<div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
			<div className="flex flex-col gap-3 p-4">
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" variant="secondary" onClick={() => setDirty((prev) => !prev)}>
						{t(m.gallery_action_toggle_dirty)}
					</Button>
					<Button size="sm" variant="secondary" onClick={() => setInvalid((prev) => !prev)}>
						{t(m.gallery_action_toggle_save_invalid)}
					</Button>
					<Button size="sm" variant="secondary" onClick={() => setSaving((prev) => !prev)}>
						{t(m.gallery_action_toggle_save_saving)}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => toast.info(t(m.gallery_demo_toast_info))}
					>
						{t(m.gallery_demo_toast_savebar_btn)}
					</Button>
				</div>
				<Field label={t(m.gallery_demo_label_session_name)}>
					<Input defaultValue={t(m.gallery_demo_placeholder_name)} />
				</Field>
				<span className="text-xs tabular-nums text-muted-foreground">
					{m.gallery_demo_save_count({ count: String(saveCount) }, opts)}
				</span>
			</div>
			<SaveBar
				dirtyCount={dirty ? 2 : 0}
				message={invalid ? undefined : t(m.gallery_demo_save_bar_affects)}
				invalid={invalid}
				invalidCount={invalid ? 1 : 0}
				saving={saving}
				onSave={() => setSaveCount((prev) => prev + 1)}
				onDiscard={() => setDirty(false)}
			/>
		</div>
	);
}

export function CommandPaletteSection({
	locale,
	openKey,
	onOpenKeyChange,
	onThemeChange,
}: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [query, setQuery] = useState("");
	const [lastAction, setLastAction] = useState("");

	const items: PaletteItem[] = [
		{
			id: "chat-1",
			group: "chats",
			icon: <MessageSquare className="size-4" />,
			title: t(m.gallery_demo_palette_chat_1),
			detail: t(m.gallery_demo_meta_today),
			run: () => setLastAction(t(m.gallery_demo_palette_chat_1)),
		},
		{
			id: "task-1",
			group: "tasks",
			icon: <CalendarClock className="size-4" />,
			title: t(m.gallery_demo_palette_task_1),
			detail: t(m.gallery_demo_meta_tomorrow),
			run: () => setLastAction(t(m.gallery_demo_palette_task_1)),
		},
		{
			id: "setting-1",
			group: "settings",
			icon: <Settings className="size-4" />,
			title: t(m.gallery_demo_palette_setting_1),
			run: () => setLastAction(t(m.gallery_demo_palette_setting_1)),
		},
		{
			id: "lib-1",
			group: "library",
			icon: <Image className="size-4" />,
			title: t(m.gallery_demo_palette_lib_1),
			run: () => setLastAction(t(m.gallery_demo_palette_lib_1)),
		},
		{
			id: "contact-1",
			group: "contacts",
			icon: <Users className="size-4" />,
			title: t(m.gallery_demo_avatar_alice),
			run: () => setLastAction(t(m.gallery_demo_avatar_alice)),
		},
		{
			id: "cmd-1",
			group: "commands",
			icon: <Terminal className="size-4" />,
			title: t(m.gallery_demo_palette_cmd_1),
			run: () => {
				onThemeChange("dark");
				setLastAction(t(m.gallery_demo_palette_cmd_1));
			},
			actions: [
				{
					id: "run-now",
					label: t(m.gallery_action_open_item),
					run: () => setLastAction(t(m.gallery_action_open_item)),
				},
			],
		},
		{
			id: "cmd-2",
			group: "commands",
			icon: <FolderOpen className="size-4" />,
			title: t(m.gallery_action_open_dialog),
			run: () => onOpenKeyChange("dialog"),
		},
	];

	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Button variant="secondary" onClick={() => onOpenKeyChange("command-palette")}>
				{t(m.gallery_action_open_palette)}
			</Button>
			{lastAction ? (
				<span className="text-xs text-muted-foreground">
					{m.gallery_demo_last_action({ action: lastAction }, opts)}
				</span>
			) : null}
			<CommandPalette
				open={openKey === "command-palette"}
				onOpenChange={(next) => onOpenKeyChange(next ? "command-palette" : undefined)}
				query={query}
				onQueryChange={setQuery}
				items={items}
			/>
		</div>
	);
}
