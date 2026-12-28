"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Code2, Plus } from "lucide-react";
import { Button, EmptyState, SegmentedControl } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export type MobileWorkspaceTab = "process" | "todos";

export function WorkspaceMobileTabs({
	value,
	nonCoding,
	changedFileCount,
	todoCount,
	doneTodos,
	onChange,
	onOpenChanges,
}: {
	readonly value: MobileWorkspaceTab;
	readonly nonCoding: boolean;
	readonly changedFileCount: number | undefined;
	readonly todoCount: number;
	readonly doneTodos: number;
	readonly onChange: (next: MobileWorkspaceTab) => void;
	readonly onOpenChanges: () => void;
}) {
	return (
		<div className="shrink-0 border-b border-border px-4 py-2">
			<SegmentedControl
				aria-label={m.workspace_panel_title()}
				fullWidth
				value={value}
				onValueChange={(next) => {
					if (next === "changes") onOpenChanges();
					else onChange(next as MobileWorkspaceTab);
				}}
				options={[
					{ value: "process", label: m.workspace_mobile_tab_process() },
					...(!nonCoding
						? [
								{
									value: "changes" as const,
									label:
										changedFileCount !== undefined && changedFileCount > 0
											? `${m.workspace_panel_tab_changes()} ${changedFileCount}`
											: m.workspace_panel_tab_changes(),
								},
							]
						: []),
					{
						value: "todos",
						label:
							todoCount > 0
								? `${m.workspace_mobile_tab_todos()} ${doneTodos}/${todoCount}`
								: m.workspace_mobile_tab_todos(),
					},
				]}
			/>
		</div>
	);
}

export function WorkspaceEmptyState() {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const createWorkspace = useMutation(
		orpc.admin.workspace.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_workspace_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				toast.success(m.toast_workspace_created());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
				await navigate({ params: { sessionId }, to: "/workspace/$sessionId" });
			},
		}),
	);

	return (
		<div className="grid h-full place-items-center bg-background px-6">
			<EmptyState
				icon={<Code2 aria-hidden="true" />}
				title={m.workspace_welcome_title()}
				description={m.workspace_welcome_description()}
				action={
					<Button
						size="sm"
						variant="primary"
						loading={createWorkspace.isPending}
						disabled={disconnected || createWorkspace.isPending}
						leadingIcon={<Plus aria-hidden="true" />}
						onClick={() => createWorkspace.mutate({})}
					>
						{m.workspace_new()}
					</Button>
				}
			/>
		</div>
	);
}
