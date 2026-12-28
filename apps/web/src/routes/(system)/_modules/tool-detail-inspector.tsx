"use client";

import { RotateCcw, Save, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS, type ToolCatalogEntry } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	StatusBadge,
	Switch,
	Tag,
	Textarea,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	SOURCE_LABEL,
	STATUS_LABEL,
	SURFACE_LABEL,
	formatAmount,
} from "./tool-compression-shared";

export interface ToolDetailInspectorProps {
	readonly tool: ToolCatalogEntry | null;
	readonly savingRewrite: boolean;
	readonly resettingRewrite: boolean;
	readonly togglingOverride: boolean;
	readonly spawning: boolean;
	readonly onSaveRewrite: (toolName: string, text: string) => Promise<boolean>;
	readonly onResetRewrite: (toolName: string, previousText: string) => void;
	readonly onToggleOverride: (toolName: string, enabled: boolean) => void;
	readonly onSpawnCompress: (toolName: string) => void;
}

export function ToolStatusBadge({ tool }: { readonly tool: ToolCatalogEntry }) {
	if (tool.status === "compressed") {
		return <StatusBadge state="ok" label={STATUS_LABEL.compressed()} />;
	}
	if (tool.status === "stale") {
		return <StatusBadge state="wait" label={STATUS_LABEL.stale()} />;
	}
	if (tool.status === "disabled") {
		return <StatusBadge state="off" label={STATUS_LABEL.disabled()} />;
	}
	return null;
}

export function ToolDetailInspector({
	tool,
	savingRewrite,
	resettingRewrite,
	togglingOverride,
	spawning,
	onSaveRewrite,
	onResetRewrite,
	onToggleOverride,
	onSpawnCompress,
}: ToolDetailInspectorProps) {
	const { disconnected } = useConnection();
	const baseline = tool?.compressedDescription ?? "";
	const [draft, setDraft] = useState<string>(baseline);

	useEffect(() => {
		setDraft(tool?.compressedDescription ?? "");
	}, [tool?.name, tool?.compressedDescription]);

	const dirty = tool !== null && draft !== baseline;
	const canSave = tool !== null && dirty && draft.trim().length > 0 && !disconnected;
	const canReset = tool !== null && tool.compressedDescription !== null && !disconnected;

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (tool === null || draft.trim().length === 0) return false;
		return onSaveRewrite(tool.name, draft.trim());
	}, [draft, onSaveRewrite, tool]);

	const handleDiscard = useCallback(() => {
		setDraft(tool?.compressedDescription ?? "");
	}, [tool]);

	useUnsavedChanges({
		dirty,
		name: tool?.name ?? m.settings_tools_unsaved_rewrite(),
		count: dirty ? 1 : 0,
		save: handleSave,
		discard: handleDiscard,
	});

	if (tool === null) {
		return (
			<div className="p-5 text-sm text-muted-foreground">{m.settings_tools_panel_empty()}</div>
		);
	}

	return (
		<div className="flex flex-col gap-5 p-4">
			<div className="flex flex-col gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<span className="font-mono text-sm font-semibold break-all text-ink">{tool.name}</span>
					<ToolStatusBadge tool={tool} />
				</div>
				<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
					<span>
						{SOURCE_LABEL[tool.sourceKind]()} · {tool.sourceLabel}
					</span>
					<Tag>{SURFACE_LABEL[tool.surface]()}</Tag>
					{tool.deferred ? <Tag>{m.tools_compression_deferred()}</Tag> : null}
				</div>
				<p className="font-mono text-xs text-muted-foreground tabular-nums">
					{formatAmount(tool.originalTokens)} → {formatAmount(tool.effectiveTokens)}
					{tool.savedTokens > 0
						? ` · ${m.tools_compression_tokens_saved({ count: formatAmount(tool.savedTokens) })}`
						: ""}
				</p>
			</div>

			<div className="flex flex-col gap-1.5">
				<div className="flex items-baseline justify-between gap-2">
					<h3 className="text-xs font-medium text-muted-foreground">
						{m.tools_compression_original_description()}
					</h3>
					<span className="text-xs text-muted-foreground tabular-nums">
						{m.tools_compression_original_size({
							chars: formatAmount(tool.originalChars),
							tokens: formatAmount(tool.originalTokens),
						})}
					</span>
				</div>
				<CodeBlock code={tool.originalDescription} maxHeight={180} copyable wrap />
			</div>

			<div className="flex flex-col gap-1.5">
				<h3 className="text-xs font-medium text-muted-foreground">
					{m.tools_compression_parameters()}
				</h3>
				{tool.parametersSummary === undefined ? (
					<p className="text-xs text-muted-foreground">{m.tools_compression_no_parameters()}</p>
				) : (
					<CodeBlock code={tool.parametersSummary} maxHeight={140} copyable wrap />
				)}
			</div>

			<div className="flex flex-col gap-2 border-t border-border pt-4">
				{tool.status === "stale" ? (
					<p className="text-xs text-warning">{m.tools_compression_stale_hint()}</p>
				) : null}
				{tool.compressedDescription !== null && !tool.overrideEnabled ? (
					<p className="text-xs text-muted-foreground">{m.tools_compression_disabled_hint()}</p>
				) : null}

				<div className="flex items-baseline justify-between gap-2">
					<span className="text-xs font-medium text-muted-foreground">
						{m.tools_compression_compressed_description()}
					</span>
					<span className="font-mono text-xs text-muted-foreground tabular-nums">
						{m.tools_compression_char_count({
							count: draft.length,
							max: TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS,
						})}
					</span>
				</div>

				<Textarea
					mono
					rows={6}
					autoGrow={{ maxRows: 16 }}
					maxLength={TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS}
					placeholder={m.tools_compression_compressed_placeholder()}
					aria-label={m.tools_compression_compressed_description()}
					value={draft}
					onValueChange={setDraft}
				/>

				<div className="flex items-center justify-between gap-2 pt-1">
					<span className="text-sm text-ink">{m.tools_compression_override_enabled()}</span>
					<Switch
						aria-label={m.tools_compression_override_enabled()}
						checked={tool.overrideEnabled}
						disabled={disconnected || tool.compressedDescription === null || togglingOverride}
						onCheckedChange={(enabled) => onToggleOverride(tool.name, enabled)}
					/>
				</div>

				<div className="flex flex-wrap gap-2 pt-2">
					<Button
						size="sm"
						variant="primary"
						disabled={!canSave}
						loading={savingRewrite}
						leadingIcon={<Save aria-hidden="true" />}
						onClick={() => void handleSave()}
					>
						{m.tools_compression_save_rewrite()}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={!canReset}
						loading={resettingRewrite}
						leadingIcon={<RotateCcw aria-hidden="true" />}
						onClick={() => {
							if (tool.compressedDescription === null) return;
							onResetRewrite(tool.name, tool.compressedDescription);
						}}
					>
						{m.tools_compression_reset_rewrite()}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || spawning}
						loading={spawning}
						leadingIcon={<Sparkles aria-hidden="true" />}
						onClick={() => onSpawnCompress(tool.name)}
					>
						{m.tools_compression_compress_agent()}
					</Button>
				</div>
			</div>
		</div>
	);
}
