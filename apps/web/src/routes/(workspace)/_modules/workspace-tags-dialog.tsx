"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, Dialog, DialogContent, Field, Input } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function parseWorkspaceTags(raw: string): string[] {
	return raw
		.split(",")
		.map((tag) => tag.trim())
		.filter((tag) => tag.length > 0);
}

export function WorkspaceTagsDialog({
	open,
	onOpenChange,
	sessionId,
	tags,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly sessionId: string;
	readonly tags: readonly string[];
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [value, setValue] = useState(tags.join(", "));

	useEffect(() => {
		if (open) setValue(tags.join(", "));
	}, [open, tags]);

	const updateTags = useMutation(
		orpc.admin.workspace.update.mutationOptions({
			onError: (error) =>
				toast.error(m.workspace_tags_save_failed(), { description: errorMessage(error) }),
		}),
	);

	const handleSave = () => {
		const previousTags = [...tags];
		const nextTags = parseWorkspaceTags(value);
		updateTags.mutate(
			{ sessionId, tags: nextTags },
			{
				onSuccess: async () => {
					onOpenChange(false);
					await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
					toast.success(m.workspace_tags_saved(), {
						undo: async () => {
							await updateTags.mutateAsync({ sessionId, tags: previousTags });
							await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
						},
					});
				},
			},
		);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={m.workspace_tags()}
				footer={
					<>
						<Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
							{m.cancel()}
						</Button>
						<Button
							size="sm"
							variant="primary"
							loading={updateTags.isPending}
							disabled={disconnected || updateTags.isPending}
							onClick={handleSave}
						>
							{m.save()}
						</Button>
					</>
				}
			>
				<Field label={m.workspace_tags()} hint={m.workspace_tags_hint()}>
					<Input value={value} onValueChange={setValue} autoFocus />
				</Field>
			</DialogContent>
		</Dialog>
	);
}
