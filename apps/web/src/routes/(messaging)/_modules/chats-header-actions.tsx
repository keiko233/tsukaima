import { Archive, Check, Pencil, Phone, Radio, RotateCcw, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { StatusIcon, Tag, type LedgerDensity, type PageHeaderAction } from "@tsukaima/ui";
import type { HarnessConnectionHint } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";

function harnessConnectionLabel(
	connection: "open" | "reconnecting" | "closed",
	hint: HarnessConnectionHint | undefined,
): string {
	if (hint === "stream_gap_reloaded") return m.harness_status_stream_gap_reloaded();
	if (hint === "resuming_from_cursor") return m.harness_status_resuming_from_cursor();
	if (connection === "reconnecting") return m.harness_status_reconnecting();
	if (connection === "closed") return m.harness_status_disconnected();
	return m.harness_status_connected();
}

export function buildChatsHeaderMeta({
	hasMultipleSessions,
	sessionTitle,
	kindMeta,
	externalEligible,
	channelConnected,
	archived,
	hasHarness,
	harnessConnection,
	harnessHint,
}: {
	readonly hasMultipleSessions: boolean;
	readonly sessionTitle: string;
	readonly kindMeta: string;
	readonly externalEligible: boolean;
	readonly channelConnected: boolean;
	readonly archived: boolean;
	readonly hasHarness: boolean;
	readonly harnessConnection: "open" | "reconnecting" | "closed";
	readonly harnessHint: HarnessConnectionHint | undefined;
}): ReactNode[] {
	const meta: ReactNode[] = [];
	if (hasMultipleSessions) meta.push(sessionTitle);
	meta.push(kindMeta);
	if (externalEligible) {
		meta.push(
			<span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
				<StatusIcon state={channelConnected ? "on" : "bad"} size={14} aria-hidden />
				<span>{channelConnected ? m.chats_connected() : m.chats_disconnected()}</span>
			</span>,
		);
	}
	if (archived) {
		meta.push(<Tag>{m.archived()}</Tag>);
	}
	if (hasHarness && harnessConnection !== "open") {
		meta.push(
			<span className={harnessConnection === "reconnecting" ? "text-warning" : "text-destructive"}>
				{harnessConnectionLabel(harnessConnection, harnessHint)}
			</span>,
		);
	}
	return meta;
}

export function buildChatsHeaderActions({
	archived,
	isExternal,
	isReceiving,
	hasSiblings = false,
	voiceCallOpen,
	disconnected,
	inspectorToggle,
	density,
	onOpenVoiceCall,
	onRename,
	onMakeReceiving,
	onArchive,
	onRestore,
	onDensityChange,
	onDelete,
}: {
	readonly archived: boolean;
	readonly isExternal: boolean;
	readonly isReceiving: boolean;
	readonly hasSiblings?: boolean;
	readonly voiceCallOpen: boolean;
	readonly disconnected: boolean;
	readonly inspectorToggle: PageHeaderAction;
	readonly density: LedgerDensity;
	readonly onOpenVoiceCall: () => void;
	readonly onRename: () => void;
	readonly onMakeReceiving: () => void;
	readonly onArchive: () => void;
	readonly onRestore: () => void;
	readonly onDensityChange: (next: LedgerDensity) => void;
	readonly onDelete: () => void;
}): PageHeaderAction[] {
	const densityOptions: readonly { value: LedgerDensity; label: string }[] = [
		{ value: "brief", label: m.chats_density_brief() },
		{ value: "standard", label: m.chats_density_standard() },
		{ value: "detailed", label: m.chats_density_detailed() },
	];

	return [
		...(archived
			? []
			: [
					{
						id: "voice-call",
						label: m.voice_call_open(),
						icon: <Phone aria-hidden="true" />,
						pressed: voiceCallOpen,
						disabled: disconnected,
						onSelect: onOpenVoiceCall,
					},
				]),
		inspectorToggle,
		{
			id: "rename",
			label: m.rename(),
			icon: <Pencil aria-hidden="true" />,
			overflow: true,
			disabled: disconnected,
			onSelect: onRename,
		},
		...(isExternal && !isReceiving
			? [
					{
						id: "set-receiving",
						label: m.chats_set_receiving(),
						icon: <Radio aria-hidden="true" />,
						overflow: true,
						disabled: disconnected,
						onSelect: onMakeReceiving,
					},
				]
			: []),
		...(archived
			? [
					{
						id: "restore",
						label: m.restore(),
						icon: <RotateCcw aria-hidden="true" />,
						overflow: true,
						disabled: disconnected,
						onSelect: onRestore,
					},
				]
			: !isReceiving
				? [
						{
							id: "archive",
							label: m.archive(),
							icon: <Archive aria-hidden="true" />,
							overflow: true,
							disabled: disconnected,
							onSelect: onArchive,
						},
					]
				: hasSiblings
					? [
							{
								id: "archive",
								label: m.archive(),
								description: m.command_archive_receiving_hint(),
								icon: <Archive aria-hidden="true" />,
								overflow: true,
								disabled: true,
							},
						]
					: []),
		...densityOptions.map((option) => ({
			id: `density-${option.value}`,
			label: option.label,
			icon: density === option.value ? <Check aria-hidden="true" /> : <span className="size-4" />,
			overflow: true,
			pressed: density === option.value,
			onSelect: () => onDensityChange(option.value),
		})),
		{
			id: "delete",
			label: m.delete_session(),
			icon: <Trash2 aria-hidden="true" />,
			overflow: true,
			destructive: true,
			disabled: disconnected,
			onSelect: onDelete,
		},
	];
}
