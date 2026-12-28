import { Link } from "@tanstack/react-router";
import {
	Archive,
	Check,
	GitBranch,
	Pencil,
	PhoneCall,
	RotateCcw,
	Square,
	Tag as TagIcon,
	Trash2,
} from "lucide-react";
import type { ReactNode } from "react";
import type { WorkspaceDetail } from "@tsukaima/contracts";
import {
	StatusBadge,
	Tag,
	TextLink,
	type LedgerDensity,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { statusFromWorkspaceTask } from "@/lib/status";
import { m } from "@/paraglide/messages";

export function isNonCodingWorkspace(workspace: WorkspaceDetail["workspace"] | undefined): boolean {
	return workspace?.workspaceKind === "sandbox" || workspace?.workspaceKind === "maintenance";
}

const COMMIT_HASH_RE = /^[0-9a-f]{8,64}$/iu;

export function formatBaseRefLabel(baseRef: string): string {
	const trimmed = baseRef.trim();
	return COMMIT_HASH_RE.test(trimmed) ? trimmed.slice(0, 7) : trimmed;
}

export function buildWorkspaceHeaderMeta({
	workspace,
	parentTitle,
	changedFileCount,
	archived,
	compact = false,
}: {
	readonly workspace: WorkspaceDetail["workspace"] | undefined;
	readonly parentTitle: string | undefined;
	readonly changedFileCount: number | undefined;
	readonly archived: boolean;
	readonly compact?: boolean;
}): ReactNode[] {
	const meta: ReactNode[] = [];
	if (!workspace) {
		if (archived) meta.push(<Tag key="archived">{m.archived()}</Tag>);
		return meta;
	}

	const nonCoding = isNonCodingWorkspace(workspace);
	// P-WS-22: On compact, keep header meta to file count and status only (one line).
	if (!compact && !nonCoding && workspace.baseRef.trim().length > 0) {
		meta.push(
			<span key="base" className="inline-flex items-center gap-1">
				<GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
				<span className="font-mono">
					{m.workspace_based_on({ baseRef: formatBaseRefLabel(workspace.baseRef) })}
				</span>
			</span>,
		);
	}
	if (!nonCoding && changedFileCount !== undefined && changedFileCount > 0) {
		meta.push(
			<span key="files" className="shrink-0 whitespace-nowrap tabular-nums">
				{changedFileCount === 1
					? m.workspace_files_changed_one()
					: m.workspace_files_changed({ count: changedFileCount })}
			</span>,
		);
	}
	if (!compact && workspace.parentSessionId) {
		const label = parentTitle
			? m.workspace_from_chat({ title: parentTitle })
			: m.workspace_from_chat({ title: workspace.parentSessionId });
		meta.push(
			<TextLink
				key="parent"
				render={<Link params={{ sessionId: workspace.parentSessionId }} to="/chat/$sessionId" />}
			>
				{label}
			</TextLink>,
		);
	}
	if (!compact && workspace.workspaceKind === "sandbox") {
		meta.push(<Tag key="kind">{m.workspace_sandbox_badge()}</Tag>);
	} else if (!compact && workspace.workspaceKind === "maintenance") {
		meta.push(<Tag key="kind">{m.workspace_maintenance_badge()}</Tag>);
	}
	if (workspace.taskStatus) {
		const spec = statusFromWorkspaceTask(workspace.taskStatus);
		meta.push(
			<StatusBadge
				key="status"
				state={spec.state}
				{...(spec.label ? { label: spec.label } : {})}
			/>,
		);
	}
	if (archived) {
		meta.push(<Tag key="archived">{m.archived()}</Tag>);
	}
	return meta;
}

export function buildWorkspaceHeaderActions({
	active,
	stopping = false,
	archived,
	voiceCallOpen,
	disconnected,
	inspectorToggle,
	density,
	extraPrimaryActions = [],
	onAbort,
	onRename,
	onEditTags,
	onOpenVoiceCall,
	onArchive,
	onRestore,
	onDensityChange,
	onDelete,
}: {
	readonly active: boolean;
	readonly stopping?: boolean;
	readonly archived: boolean;
	readonly voiceCallOpen: boolean;
	readonly disconnected: boolean;
	readonly inspectorToggle: PageHeaderAction;
	readonly density: LedgerDensity;
	readonly extraPrimaryActions?: readonly PageHeaderAction[];
	readonly onAbort: () => void;
	readonly onRename: () => void;
	readonly onEditTags: () => void;
	readonly onOpenVoiceCall: () => void;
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
		...(active
			? [
					{
						id: "stop-run",
						label: m.workspace_stop_action(),
						icon: <Square aria-hidden="true" />,
						destructive: true,
						loading: stopping,
						disabled: disconnected || stopping,
						onSelect: onAbort,
					} satisfies PageHeaderAction,
				]
			: []),
		...extraPrimaryActions,
		inspectorToggle,
		{
			id: "rename",
			label: m.rename(),
			icon: <Pencil aria-hidden="true" />,
			overflow: true,
			disabled: disconnected,
			onSelect: onRename,
		},
		{
			id: "tags",
			label: m.workspace_tags(),
			icon: <TagIcon aria-hidden="true" />,
			overflow: true,
			disabled: disconnected,
			onSelect: onEditTags,
		},
		...(archived
			? []
			: [
					{
						id: "voice-call",
						label: m.voice_call_open(),
						icon: <PhoneCall aria-hidden="true" />,
						overflow: true,
						pressed: voiceCallOpen,
						disabled: disconnected,
						onSelect: onOpenVoiceCall,
					} satisfies PageHeaderAction,
				]),
		archived
			? {
					id: "restore",
					label: m.restore(),
					icon: <RotateCcw aria-hidden="true" />,
					overflow: true,
					disabled: disconnected,
					onSelect: onRestore,
				}
			: {
					id: "archive",
					label: m.archive(),
					icon: <Archive aria-hidden="true" />,
					overflow: true,
					disabled: disconnected,
					onSelect: onArchive,
				},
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
