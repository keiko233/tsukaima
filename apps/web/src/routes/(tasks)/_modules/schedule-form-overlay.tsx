"use client";

import type { ScheduleDetail } from "@tsukaima/contracts";
import { X } from "lucide-react";
import { Drawer, IconButton } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { ScheduleFormPanel } from "./schedule-form-panel";

export function ScheduleFormOverlay({
	open,
	wide,
	compact,
	mode,
	title,
	source,
	initialSessionId,
	onClose,
	onSaved,
	onRequestRunNow,
}: {
	readonly open: boolean;
	readonly wide: boolean;
	readonly compact: boolean;
	readonly mode: "create" | "edit";
	readonly title: string;
	readonly source?: ScheduleDetail;
	readonly initialSessionId?: string;
	readonly onClose: () => void;
	readonly onSaved: (schedule: ScheduleDetail) => void;
	readonly onRequestRunNow?: (schedule: ScheduleDetail) => void;
}) {
	const formProps = {
		mode,
		...(source ? { source } : {}),
		...(initialSessionId ? { initialSessionId } : {}),
		onCancel: onClose,
		onSaved,
		...(onRequestRunNow ? { onRequestRunNow } : {}),
	};

	if (wide) {
		if (!open) return null;
		return (
			<aside
				aria-label={title}
				className="flex h-full min-h-0 w-inspector shrink-0 flex-col border-l border-border bg-sidebar"
			>
				<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
					<h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{title}</h2>
					<IconButton
						size="sm"
						label={m.tasks_v2_close_panel()}
						icon={<X aria-hidden="true" />}
						onClick={onClose}
					/>
				</header>
				<div className="min-h-0 flex-1">
					<ScheduleFormPanel {...formProps} />
				</div>
			</aside>
		);
	}

	return (
		<Drawer
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
			side={compact ? "bottom" : "right"}
			title={title}
		>
			{open ? <ScheduleFormPanel {...formProps} /> : null}
		</Drawer>
	);
}
