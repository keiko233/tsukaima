"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { UserTrustLevel } from "@tsukaima/contracts";
import { Select, SelectContent, SelectItem, SelectList, SelectTrigger } from "@tsukaima/ui";
import { useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	CONTACTS_USER_TRUST_LEVELS,
	normalizeTrustLevel,
	trustLevelLabel,
} from "./contacts-helpers";

/**
 * Immediate-save trust level selector (P-CT-05, GAP-16, SAVE-04).
 * Stored as a label only; never presents blocking semantics.
 */
export function ContactsTrustSelect({
	ariaLabel,
	currentTrustLevel,
	userId,
}: {
	readonly ariaLabel: string;
	readonly currentTrustLevel: string;
	readonly userId: string;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const normalized = normalizeTrustLevel(currentTrustLevel);
	const [displayValue, setDisplayValue] = useState<UserTrustLevel>(normalized);
	const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
	const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		setDisplayValue(normalized);
	}, [normalized, userId]);

	useEffect(() => {
		return () => {
			if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
		};
	}, []);

	const updateTrust = useMutation(
		orpc.admin.users.update.mutationOptions({
			onMutate: () => {
				if (savedTimerRef.current !== null) {
					clearTimeout(savedTimerRef.current);
					savedTimerRef.current = null;
				}
				setSaveState("saving");
			},
			onError: (error) => {
				setDisplayValue(normalized);
				setSaveState("idle");
				toast.error(m.contacts_trust_save_failed(), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (updated) => {
				setDisplayValue(normalizeTrustLevel(updated.trustLevel));
				setSaveState("saved");
				savedTimerRef.current = setTimeout(() => {
					savedTimerRef.current = null;
					setSaveState("idle");
				}, 2_000);
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.users.get.key({ input: { userId } }) }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.users.list.key() }),
				]);
			},
		}),
	);

	return (
		<div className="flex items-center gap-2">
			{saveState === "saving" ? (
				<span aria-live="polite" className="text-xs text-muted-foreground">
					{m.contacts_trust_saving()}
				</span>
			) : saveState === "saved" ? (
				<span aria-live="polite" className="text-xs text-success">
					{m.contacts_trust_saved()}
				</span>
			) : null}
			<Select<UserTrustLevel>
				value={displayValue}
				disabled={disconnected || updateTrust.isPending}
				onValueChange={(next) => {
					if (next === displayValue) return;
					setDisplayValue(next);
					updateTrust.mutate({ trustLevel: next, userId });
				}}
			>
				<SelectTrigger aria-label={ariaLabel} className="w-36">
					{/* Value is provided automatically via SelectItem label collection */}
				</SelectTrigger>
				<SelectContent>
					<SelectList>
						{CONTACTS_USER_TRUST_LEVELS.map((level) => (
							<SelectItem key={level} value={level} label={trustLevelLabel(level)}>
								{trustLevelLabel(level)}
							</SelectItem>
						))}
					</SelectList>
				</SelectContent>
			</Select>
		</div>
	);
}
