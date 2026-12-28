"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MemoryRow } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function useMemoryMutations() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();

	const invalidate = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.memory.key() });
	};

	const approveMutation = useMutation(orpc.admin.memory.approve.mutationOptions());
	const rejectMutation = useMutation(orpc.admin.memory.reject.mutationOptions());
	const revokeMutation = useMutation(orpc.admin.memory.revoke.mutationOptions());
	const pinMutation = useMutation(orpc.admin.memory.pin.mutationOptions());
	const updateMutation = useMutation(orpc.admin.memory.update.mutationOptions());
	const expireMutation = useMutation(orpc.admin.memory.expire.mutationOptions());
	const compactMutation = useMutation(orpc.admin.memory.compact.mutationOptions());

	const handleApprove = async (memory: MemoryRow) => {
		if (disconnected) return;
		try {
			await approveMutation.mutateAsync({ id: memory.id });
			await invalidate();
			toast.show({
				title: m.library_memories_approved_toast(),
				undo: async () => {
					await updateMutation.mutateAsync({ id: memory.id, status: "pending" });
					await invalidate();
					toast.success(m.library_memories_restored_toast());
				},
			});
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		}
	};

	const handleReject = async (memory: MemoryRow) => {
		if (disconnected) return;
		try {
			await rejectMutation.mutateAsync({ id: memory.id });
			await invalidate();
			toast.show({
				title: m.library_memories_rejected_toast(),
				undo: async () => {
					await updateMutation.mutateAsync({ id: memory.id, status: "pending" });
					await invalidate();
					toast.success(m.library_memories_restored_toast());
				},
			});
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		}
	};

	const handleRememberAll = async (pendingRows: readonly MemoryRow[]) => {
		if (disconnected || pendingRows.length === 0) return;
		try {
			await Promise.all(pendingRows.map((row) => approveMutation.mutateAsync({ id: row.id })));
			await invalidate();
			toast.show({
				title: m.library_memories_remember_all_done({ count: pendingRows.length }),
				undo: async () => {
					await Promise.all(
						pendingRows.map((row) => updateMutation.mutateAsync({ id: row.id, status: "pending" })),
					);
					await invalidate();
				},
			});
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		}
	};

	const handleTogglePin = async (memory: MemoryRow) => {
		if (disconnected) return;
		const nextPinned = !memory.pinned;
		try {
			await pinMutation.mutateAsync({ id: memory.id, pinned: nextPinned });
			await invalidate();
			toast.show({
				title: nextPinned
					? m.library_memories_pinned_toast()
					: m.library_memories_unpinned_toast(),
				undo: async () => {
					await pinMutation.mutateAsync({ id: memory.id, pinned: memory.pinned });
					await invalidate();
				},
			});
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		}
	};

	// Revoke uses undo (`update({ status: "active" })`), verified by server test (P-LB-09, P-LB-12).
	const handleForget = async (memory: MemoryRow) => {
		if (disconnected) return;
		const prevStatus = memory.status;
		try {
			await revokeMutation.mutateAsync({ id: memory.id });
			await invalidate();
			toast.show({
				title: m.library_memories_forgotten_toast(),
				undo: async () => {
					await updateMutation.mutateAsync({
						id: memory.id,
						status: prevStatus === "revoked" ? "active" : prevStatus,
					});
					await invalidate();
					toast.success(m.library_memories_restored_toast());
				},
			});
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
		}
	};

	const runExpire = async () => {
		const { expired } = await expireMutation.mutateAsync(undefined);
		toast.success(m.memories_expired({ count: expired }));
		await invalidate();
	};

	const runCompact = async (conversationId: string): Promise<boolean> => {
		if (disconnected || conversationId.trim() === "") return false;
		try {
			const result = await compactMutation.mutateAsync({
				conversationId: conversationId.trim(),
			});
			toast.success(result.created ? m.memories_compacted() : m.memories_nothing_to_compact());
			await invalidate();
			return true;
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
			return false;
		}
	};

	const saveEdit = async (input: {
		id: string;
		summary: string;
		content: string;
		importance: number;
		expiresAt: string;
	}): Promise<boolean> => {
		if (disconnected) return false;
		try {
			await updateMutation.mutateAsync({
				content: input.content,
				expiresAt: input.expiresAt.trim() === "" ? null : input.expiresAt,
				id: input.id,
				importance: input.importance,
				summary: input.summary,
			});
			toast.success(m.memories_updated());
			await invalidate();
			return true;
		} catch (error) {
			toast.error(m.library_memories_action_failed(), { description: errorMessage(error) });
			return false;
		}
	};

	return {
		disconnected,
		expirePending: expireMutation.isPending,
		compactPending: compactMutation.isPending,
		updatePending: updateMutation.isPending,
		handleApprove,
		handleReject,
		handleRememberAll,
		handleTogglePin,
		handleForget,
		runExpire,
		runCompact,
		saveEdit,
	};
}
