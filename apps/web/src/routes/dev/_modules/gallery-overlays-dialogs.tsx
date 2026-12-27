"use client";

import {
	Button,
	ConfirmDialog,
	Dialog,
	DialogClose,
	DialogContent,
	Drawer,
	Field,
	Input,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	NumberInput,
	Select,
	SelectContent,
	SelectItem,
	SelectList,
	SelectTrigger,
	Switch,
	UnsavedChangesDialog,
	useUnsavedChanges,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { Archive, Ellipsis, Trash2 } from "lucide-react";
import { useState } from "react";
import { useGalleryText } from "./gallery-i18n";
import type { GallerySectionProps } from "./gallery-types";

export function DialogSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const [name, setName] = useState("");
	const [interval, setInterval] = useState(60);
	const [model, setModel] = useState("alpha-fast");
	const open = openKey === "dialog";
	const controlsOpen = openKey === "dialog-controls";

	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Button variant="secondary" onClick={() => onOpenKeyChange("dialog")}>
				{t(m.gallery_action_open_dialog)}
			</Button>
			<Button variant="secondary" onClick={() => onOpenKeyChange("dialog-controls")}>
				{t(m.gallery_demo_dialog_controls_btn)}
			</Button>
			<Dialog open={open} onOpenChange={(next) => onOpenKeyChange(next ? "dialog" : undefined)}>
				<DialogContent
					title={t(m.gallery_demo_dialog_title)}
					description={t(m.gallery_demo_dialog_desc)}
					footer={
						<>
							<DialogClose render={<Button variant="ghost">{t(m.ui_confirm_cancel)}</Button>} />
							<Button variant="primary" onClick={() => onOpenKeyChange(undefined)}>
								{t(m.gallery_action_save)}
							</Button>
						</>
					}
				>
					<Field label={t(m.gallery_demo_label_session_name)} required>
						<Input
							value={name}
							onValueChange={setName}
							placeholder={t(m.gallery_demo_placeholder_name)}
						/>
					</Field>
					<Field label={t(m.gallery_demo_label_interval)}>
						<NumberInput
							value={interval}
							onValueChange={setInterval}
							unit={t(m.gallery_demo_unit_seconds)}
							min={10}
							max={300}
						/>
					</Field>
				</DialogContent>
			</Dialog>
			<Dialog
				open={controlsOpen}
				onOpenChange={(next) => onOpenKeyChange(next ? "dialog-controls" : undefined)}
			>
				<DialogContent
					title={t(m.gallery_demo_dialog_controls_title)}
					footer={
						<DialogClose render={<Button variant="ghost">{t(m.ui_confirm_cancel)}</Button>} />
					}
				>
					<Field label={t(m.gallery_demo_label_model)}>
						<Select value={model} onValueChange={setModel}>
							<SelectTrigger placeholder={t(m.gallery_demo_placeholder_model)} />
							<SelectContent>
								<SelectList>
									<SelectItem value="alpha-fast">Alpha Fast</SelectItem>
									<SelectItem value="alpha-pro">Alpha Pro</SelectItem>
								</SelectList>
							</SelectContent>
						</Select>
					</Field>
					<Menu>
						<MenuTrigger
							render={
								<Button variant="secondary" trailingIcon={<Ellipsis />}>
									{t(m.gallery_action_open_menu)}
								</Button>
							}
						/>
						<MenuContent>
							<MenuItem onSelect={() => {}}>{t(m.gallery_action_edit)}</MenuItem>
							<MenuItem onSelect={() => {}}>{t(m.gallery_action_duplicate)}</MenuItem>
						</MenuContent>
					</Menu>
				</DialogContent>
			</Dialog>
		</div>
	);
}

export function ConfirmDialogSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [lastAction, setLastAction] = useState("");
	const dangerOpen = openKey === "confirm-danger" || openKey === "confirm-dialog";
	const rejectOpen = openKey === "confirm-reject";
	const primaryOpen = openKey === "confirm-primary";

	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Button variant="danger" filled onClick={() => onOpenKeyChange("confirm-danger")}>
				{t(m.gallery_action_open_confirm_danger)}
			</Button>
			<Button variant="secondary" onClick={() => onOpenKeyChange("confirm-reject")}>
				{t(m.gallery_action_open_confirm_reject)}
			</Button>
			<Button variant="secondary" onClick={() => onOpenKeyChange("confirm-primary")}>
				{t(m.gallery_action_open_confirm_primary)}
			</Button>
			{lastAction ? (
				<span className="text-xs text-muted-foreground">
					{m.gallery_demo_last_action({ action: lastAction }, opts)}
				</span>
			) : null}

			<ConfirmDialog
				open={dangerOpen}
				onOpenChange={(next) =>
					onOpenKeyChange(next ? "confirm-danger" : undefined)
				}
				title={t(m.gallery_demo_confirm_title)}
				description={t(m.gallery_demo_confirm_desc)}
				confirmLabel={t(m.gallery_action_delete_session)}
				confirmIcon={<Trash2 />}
				alternative={{
					label: t(m.gallery_action_archive_instead),
					icon: <Archive />,
					onSelect: () => setLastAction(t(m.gallery_action_archive_instead)),
				}}
				onConfirm={() => setLastAction(t(m.gallery_action_delete_session))}
			/>

			<ConfirmDialog
				open={rejectOpen}
				onOpenChange={(next) =>
					onOpenKeyChange(next ? "confirm-reject" : undefined)
				}
				title={t(m.gallery_demo_confirm_title)}
				description={t(m.gallery_demo_confirm_desc)}
				confirmLabel={t(m.gallery_action_delete_session)}
				confirmIcon={<Trash2 />}
				onConfirm={async () => {
					await new Promise((resolve) => setTimeout(resolve, 40));
					throw new Error(t(m.gallery_demo_error_delete_failed));
				}}
			/>

			<ConfirmDialog
				open={primaryOpen}
				onOpenChange={(next) =>
					onOpenKeyChange(next ? "confirm-primary" : undefined)
				}
				tone="primary"
				title={t(m.gallery_demo_confirm_primary_title)}
				description={t(m.gallery_demo_confirm_primary_desc)}
				confirmLabel={t(m.gallery_action_save)}
				onConfirm={() => setLastAction(t(m.gallery_action_save))}
			/>
		</div>
	);
}

export function UnsavedChangesSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, opts, t } = useGalleryText(locale);
	const [dirty, setDirty] = useState(true);
	const [failNextSave, setFailNextSave] = useState(false);
	const [status, setStatus] = useState(() => t(m.gallery_demo_unsaved_status_idle));
	const [askedCount, setAskedCount] = useState(0);
	const [directError, setDirectError] = useState<string | null>(null);
	const guard = useUnsavedGuard();

	useUnsavedChanges({
		dirty,
		name: t(m.gallery_demo_unsaved_name),
		count: 2,
		save: async () => {
			if (failNextSave) return false;
			setDirty(false);
			return true;
		},
		discard: () => {
			setDirty(false);
		},
	});

	const triggerLeave = () => {
		if (dirty) setAskedCount((prev) => prev + 1);
		guard.run(() => {
			setStatus(t(m.gallery_demo_unsaved_status_left));
		});
	};

	return (
		<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
			<div className="flex flex-wrap items-center gap-3">
				<Button variant="secondary" onClick={triggerLeave}>
					{t(m.gallery_action_simulate_leave)}
				</Button>
				<Button variant="ghost" onClick={() => setDirty((prev) => !prev)}>
					{t(m.gallery_action_toggle_dirty)}
				</Button>
				<Switch
					checked={failNextSave}
					onCheckedChange={setFailNextSave}
					label={t(m.gallery_demo_unsaved_fail_toggle)}
				/>
			</div>
			<div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
				<span>{status}</span>
				<span className="tabular-nums">
					{m.gallery_demo_unsaved_status_asked({ count: String(askedCount) }, opts)}
				</span>
			</div>
			<UnsavedChangesDialog
				open={openKey === "unsaved-changes"}
				name={t(m.gallery_demo_unsaved_name)}
				count={2}
				error={directError}
				onSaveAndLeave={() => {
					if (failNextSave) {
						setDirectError(t(m.gallery_demo_error_remote));
						return;
					}
					setDirectError(null);
					onOpenKeyChange(undefined);
				}}
				onDiscardAndLeave={() => {
					setDirectError(null);
					onOpenKeyChange(undefined);
				}}
				onStay={() => {
					setDirectError(null);
					onOpenKeyChange(undefined);
				}}
			/>
		</div>
	);
}

export function DrawerSection({ locale, openKey, onOpenKeyChange }: GallerySectionProps) {
	const { m, t } = useGalleryText(locale);
	const rightOpen = openKey === "drawer" || openKey === "drawer-right";
	const bottomOpen = openKey === "drawer-bottom";

	return (
		<div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
			<Button variant="secondary" onClick={() => onOpenKeyChange("drawer-right")}>
				{t(m.gallery_action_open_drawer_right)}
			</Button>
			<Button variant="secondary" onClick={() => onOpenKeyChange("drawer-bottom")}>
				{t(m.gallery_action_open_drawer_bottom)}
			</Button>
			<Drawer
				open={rightOpen}
				onOpenChange={(next) => onOpenKeyChange(next ? "drawer-right" : undefined)}
				side="right"
				title={t(m.gallery_demo_drawer_title)}
			>
				<div className="flex flex-col gap-4">
					<Field label={t(m.gallery_demo_label_session_name)}>
						<Input defaultValue={t(m.gallery_demo_placeholder_name)} />
					</Field>
					<p className="text-sm text-muted-foreground">{t(m.gallery_demo_schedule_desc)}</p>
				</div>
			</Drawer>
			<Drawer
				open={bottomOpen}
				onOpenChange={(next) => onOpenKeyChange(next ? "drawer-bottom" : undefined)}
				side="bottom"
				title={t(m.gallery_demo_drawer_title)}
			>
				<div className="flex flex-col gap-4">
					<p className="text-sm text-muted-foreground">{t(m.gallery_demo_schedule_desc)}</p>
				</div>
			</Drawer>
		</div>
	);
}
