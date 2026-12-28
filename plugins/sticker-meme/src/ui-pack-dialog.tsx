"use client";

import {
	Button,
	Dialog,
	DialogContent,
	Field,
	Input,
	PreferenceRow,
	Switch,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { useEffect, useState } from "react";
import { emitStickerDataChanged, joinList, type PackRow, rpcName, splitList } from "./ui-types.ts";

export function PackEditDialog(props: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onChanged: () => Promise<void>;
	readonly onDeleted: () => void;
	readonly pack: PackRow;
}) {
	const { open, onOpenChange, onChanged, onDeleted, pack } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [name, setName] = useState(pack.name);
	const [tags, setTags] = useState(joinList(pack.tags));
	const [personas, setPersonas] = useState(joinList(pack.personaIds));
	const [enabled, setEnabled] = useState(pack.enabled);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		if (!open) return;
		setName(pack.name);
		setTags(joinList(pack.tags));
		setPersonas(joinList(pack.personaIds));
		setEnabled(pack.enabled);
	}, [open, pack]);

	const savePack = async (): Promise<void> => {
		setSaving(true);
		try {
			await rpc.call(rpcName("packs.save"), {
				enabled,
				id: pack.id,
				name: name.trim(),
				personaIds: splitList(personas),
				source: pack.source,
				tags: splitList(tags),
			});
			toast.success(t.t("save_success"));
			emitStickerDataChanged();
			onOpenChange(false);
			await onChanged();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setSaving(false);
		}
	};

	void onDeleted;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={t.t("pack_edit_title")}
				dismissible={!saving}
				footer={
					<>
						<Button variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
							{t.t("close")}
						</Button>
						<Button
							variant="primary"
							loading={saving}
							disabled={saving || name.trim().length === 0}
							onClick={() => void savePack()}
						>
							{t.t("save_pack")}
						</Button>
					</>
				}
			>
				<div className="flex flex-col gap-3">
					<Field label={t.t("pack_name")}>
						<Input aria-label={t.t("pack_name")} value={name} onValueChange={setName} />
					</Field>
					<Field label={t.t("pack_tags")}>
						<Input aria-label={t.t("pack_tags")} value={tags} onValueChange={setTags} />
					</Field>
					<Field label={t.t("pack_personas")}>
						<Input aria-label={t.t("pack_personas")} value={personas} onValueChange={setPersonas} />
					</Field>
					<PreferenceRow label={t.t("pack_enabled")} className="border-b-0 px-0">
						<Switch
							aria-label={t.t("pack_enabled")}
							checked={enabled}
							onCheckedChange={setEnabled}
						/>
					</PreferenceRow>
				</div>
			</DialogContent>
		</Dialog>
	);
}
