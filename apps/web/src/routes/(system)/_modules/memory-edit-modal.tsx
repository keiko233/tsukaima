"use client";

import type { MemoryRow } from "@tsukaima/contracts";
import {
	Button,
	Dialog,
	DialogContent,
	Field,
	Input,
	NumberInput,
	Textarea,
	useUnsavedChanges,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export function MemoryEditModal({
	content,
	dirty,
	editing,
	expiresAt,
	importance,
	onClose,
	onContentChange,
	onExpiresAtChange,
	onImportanceChange,
	onSave,
	onSummaryChange,
	saving,
	summary,
	valid,
}: {
	readonly content: string;
	readonly dirty: boolean;
	readonly editing: MemoryRow | undefined;
	readonly expiresAt: string;
	readonly importance: number;
	readonly onClose: () => void;
	readonly onContentChange: (value: string) => void;
	readonly onExpiresAtChange: (value: string) => void;
	readonly onImportanceChange: (value: number) => void;
	readonly onSave: () => Promise<boolean> | void;
	readonly onSummaryChange: (value: string) => void;
	readonly saving: boolean;
	readonly summary: string;
	readonly valid: boolean;
}) {
	const guard = useUnsavedGuard();

	const dirtyCount =
		editing === undefined
			? 0
			: Number(summary !== editing.summary) +
				Number(content !== editing.content) +
				Number(importance !== editing.importance) +
				Number(expiresAt !== (editing.expiresAt ?? ""));

	useUnsavedChanges({
		dirty: editing !== undefined && dirty,
		name: m.library_memories_edit_name(),
		count: Math.max(1, dirtyCount),
		save: async () => {
			if (!valid) return false;
			const result = await onSave();
			return result !== false;
		},
		discard: onClose,
	});

	const requestClose = () => {
		if (saving) return;
		if (dirty) {
			guard.run(onClose);
			return;
		}
		onClose();
	};

	const expiresValue = expiresAt === "" ? "" : expiresAt.slice(0, 16);

	return (
		<Dialog
			open={editing !== undefined}
			onOpenChange={(open) => {
				if (!open) requestClose();
			}}
		>
			<DialogContent
				title={m.memories_edit_title()}
				description={m.memories_edit_description()}
				size="lg"
				dismissible={!saving}
				footer={
					<>
						<Button variant="ghost" disabled={saving} onClick={requestClose}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							loading={saving}
							disabled={!dirty || !valid || saving}
							onClick={() => void onSave()}
						>
							{m.save()}
						</Button>
					</>
				}
			>
				<div className="flex flex-col gap-4">
					<Field label={m.memories_field_summary()}>
						<Textarea
							rows={2}
							value={summary}
							onValueChange={onSummaryChange}
						/>
					</Field>
					<Field label={m.memories_field_content()}>
						<Textarea
							rows={4}
							value={content}
							onValueChange={onContentChange}
						/>
					</Field>
					<div className="grid gap-4 sm:grid-cols-2">
						<Field
							label={m.memories_field_importance()}
							{...(valid ? {} : { error: m.library_memories_importance_error() })}
						>
							<NumberInput
								className="w-full"
								id="memory-importance"
								invalid={!valid}
								min={0}
								max={1}
								step={0.05}
								unit=""
								value={importance}
								onValueChange={onImportanceChange}
							/>
						</Field>
						<Field label={m.memories_field_expires()}>
							<Input
								type="datetime-local"
								value={expiresValue}
								onValueChange={(next) =>
									onExpiresAtChange(next === "" ? "" : new Date(next).toISOString())
								}
							/>
						</Field>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
