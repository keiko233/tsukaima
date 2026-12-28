"use client";

import { Link } from "@tanstack/react-router";
import { Copy, Download, ExternalLink, Send } from "lucide-react";
import type { MediaDetail, MediaUsageItem } from "@tsukaima/contracts";
import {
	Button,
	CodeBlock,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	KeyValue,
	TextLink,
	type KeyValueItem,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { downloadMediaItem } from "./media-data";
import { formatBytes, formatDurationCompact, mediaOriginLabel } from "./media-helpers";

function usageLabel(usage: MediaUsageItem): string {
	const base =
		usage.kind === "message"
			? m.library_media_detail_usage_message()
			: usage.kind === "sticker"
				? m.library_media_detail_usage_sticker()
				: usage.kind === "avatar"
					? m.library_media_detail_usage_avatar()
					: usage.kind === "plugin"
						? m.library_media_detail_usage_plugin({ table: usage.table })
						: m.library_media_detail_usage_domain({ table: usage.table });
	return usage.label ? `${base} · ${usage.label}` : base;
}

export function MediaDetailInspectorBody({
	detail,
	chatTitleBySessionId,
	disconnected,
	onCopyPrompt,
	onSend,
}: {
	readonly detail: MediaDetail;
	readonly chatTitleBySessionId: ReadonlyMap<string, string>;
	readonly disconnected: boolean;
	readonly onCopyPrompt: (prompt: string) => void;
	readonly onSend: () => void;
}) {
	const origin = detail.latestOrigin;
	const prompt = origin?.prompt?.trim() ?? "";
	const duration = formatDurationCompact(detail.durationMs);
	const originChatTitle = origin?.conversationId
		? (chatTitleBySessionId.get(origin.conversationId) ?? origin.conversationId)
		: null;

	const factItems: KeyValueItem[] = [];
	if (origin === null) {
		factItems.push({
			id: "origin-missing",
			label: m.library_media_detail_source(),
			value: m.library_media_detail_origin_missing(),
		});
	}
	if (origin?.model) {
		factItems.push({
			id: "model",
			label: m.library_media_detail_model(),
			value: origin.provider ? `${origin.model} (${origin.provider})` : origin.model,
		});
	}
	if (detail.width !== null && detail.height !== null) {
		factItems.push({
			id: "dimensions",
			label: m.library_media_detail_dimensions(),
			value: `${detail.width} × ${detail.height}`,
		});
	}
	if (duration !== null) {
		factItems.push({
			id: "duration",
			label: m.library_media_detail_duration(),
			value: duration,
		});
	}
	factItems.push(
		{
			id: "size",
			label: m.library_media_detail_size(),
			value: formatBytes(detail.sizeBytes),
		},
		{
			id: "mime",
			label: m.library_media_detail_mime(),
			value: detail.mimeType,
			mono: true,
		},
		{
			id: "retention",
			label: m.library_media_detail_retention(),
			value:
				detail.favorite || detail.expiresAt === null
					? m.library_media_detail_keep_forever()
					: formatDateTime(detail.expiresAt),
		},
	);

	return (
		<div className="flex flex-col gap-5 p-4">
			<div className="flex flex-wrap gap-2">
				<Button
					variant="secondary"
					leadingIcon={<Download aria-hidden="true" />}
					onClick={() => downloadMediaItem(detail.id)}
				>
					{m.library_media_action_download()}
				</Button>
				<Button
					variant="secondary"
					leadingIcon={<Send aria-hidden="true" />}
					disabled={disconnected}
					onClick={onSend}
				>
					{m.library_media_action_send()}
				</Button>
			</div>

			{prompt.length > 0 ? (
				<section className="flex flex-col gap-2 border-t border-border pt-4">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-xs font-medium text-muted-foreground">
							{m.library_media_detail_prompt()}
						</h3>
						<TextLink
							leadingIcon={<Copy aria-hidden="true" />}
							onClick={() => onCopyPrompt(prompt)}
						>
							{m.library_media_detail_copy()}
						</TextLink>
					</div>
					<p className="max-h-40 overflow-y-auto wrap-anywhere text-sm leading-5 text-ink">
						{prompt}
					</p>
				</section>
			) : null}

			{origin !== null ? (
				<section className="flex flex-col gap-2 border-t border-border pt-4">
					<h3 className="text-xs font-medium text-muted-foreground">
						{m.library_media_detail_source()}
					</h3>
					<div className="flex flex-col gap-1 text-sm">
						<span className="font-medium text-ink">{mediaOriginLabel(origin.origin)}</span>
						{originChatTitle ? (
							<span className="truncate text-xs text-muted-foreground">{originChatTitle}</span>
						) : null}
						{origin.conversationId ? (
							<TextLink
								leadingIcon={<ExternalLink aria-hidden="true" />}
								render={
									<Link to="/chat/$sessionId" params={{ sessionId: origin.conversationId }} />
								}
							>
								{m.library_media_detail_open_chat()}
							</TextLink>
						) : null}
					</div>
				</section>
			) : null}

			<section className="border-t border-border pt-2">
				<KeyValue items={factItems} />
			</section>

			<section className="flex flex-col gap-2 border-t border-border pt-4">
				<h3 className="text-xs font-medium text-muted-foreground">
					{m.library_media_detail_used_in()}
				</h3>
				{detail.usages.length === 0 ? (
					<p className="text-sm text-muted-foreground">{m.library_media_detail_unused()}</p>
				) : (
					<ul className="flex flex-col gap-1.5 text-sm">
						{detail.usages.map((usage, index) => (
							<li
								key={`${usage.table}-${usage.recordId ?? index}`}
								className="flex min-w-0 items-center justify-between gap-2"
							>
								<span className="min-w-0 truncate text-ink-soft">{usageLabel(usage)}</span>
								{usage.conversationId ? (
									<TextLink
										render={
											<Link to="/chat/$sessionId" params={{ sessionId: usage.conversationId }} />
										}
									>
										{m.library_media_detail_open_chat()}
									</TextLink>
								) : null}
							</li>
						))}
					</ul>
				)}
			</section>

			{detail.originCount > 1 ? (
				<section className="border-t border-border pt-3">
					<Disclosure>
						<DisclosureTrigger>
							{m.library_media_detail_more_records({ count: detail.originCount })}
						</DisclosureTrigger>
						<DisclosurePanel>
							<div className="mt-2 flex flex-col gap-3">
								{detail.originRecords.map((record) => (
									<div
										key={record.id}
										className="flex flex-col gap-1 border-b border-border pb-2 last:border-b-0"
									>
										<div className="flex items-center justify-between gap-2 text-xs">
											<span className="font-medium text-ink">
												{mediaOriginLabel(record.origin)}
											</span>
											<span className="text-muted-foreground tabular-nums">
												{formatDateTime(record.createdAt)}
											</span>
										</div>
										{record.parameters ? (
											<CodeBlock
												code={JSON.stringify(record.parameters, null, 2)}
												maxHeight={160}
											/>
										) : null}
									</div>
								))}
							</div>
						</DisclosurePanel>
					</Disclosure>
				</section>
			) : null}
		</div>
	);
}
