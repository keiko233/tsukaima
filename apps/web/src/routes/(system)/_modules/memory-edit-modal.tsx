"use client";

import type { MemoryRow } from "@tsukaima/contracts";
import { Dialog, DialogContent, NumberInput } from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/button";
import { m } from "@/paraglide/messages";

const fieldClass =
	"h-8 w-full rounded-sm border border-line2 bg-transparent px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";
const textareaClass =
	"min-h-16 w-full rounded-sm border border-line2 bg-transparent px-2 py-1.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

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
	readonly onSave: () => void;
	readonly onSummaryChange: (value: string) => void;
	readonly saving: boolean;
	readonly summary: string;
	readonly valid: boolean;
}) {
	return (
		<Dialog
			open={editing !== undefined}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				title={m.memories_edit_title()}
				description={m.memories_edit_description()}
				size="lg"
				dismissible={!saving}
				footer={
					<>
						<Button variant="ghost" onClick={onClose}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							loading={saving}
							disabled={!dirty || !valid || saving}
							onClick={onSave}
						>
							{m.save()}
						</Button>
					</>
				}
			>
				<label className="flex flex-col gap-1.5 text-xs font-medium">
					<span>{m.memories_field_summary()}</span>
					<textarea
						className={textareaClass}
						value={summary}
						onChange={(event) => onSummaryChange(event.target.value)}
					/>
				</label>
				<label className="flex flex-col gap-1.5 text-xs font-medium">
					<span>{m.memories_field_content()}</span>
					<textarea
						className={textareaClass}
						value={content}
						onChange={(event) => onContentChange(event.target.value)}
					/>
				</label>
				<div className="grid gap-3 sm:grid-cols-2">
					<label className="flex flex-col gap-1.5 text-xs font-medium">
						<span>{m.memories_field_importance()}</span>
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
					</label>
					<label className="flex flex-col gap-1.5 text-xs font-medium">
						<span>{m.memories_field_expires()}</span>
						<input
							type="datetime-local"
							className={fieldClass}
							value={expiresAt === "" ? "" : expiresAt.slice(0, 16)}
							onChange={(event) =>
								onExpiresAtChange(
									event.target.value === "" ? "" : new Date(event.target.value).toISOString(),
								)
							}
						/>
					</label>
				</div>
			</DialogContent>
		</Dialog>
	);
}
