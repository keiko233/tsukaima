"use client";

import { AtSign, FileText, Image as ImageIcon } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import type {
	MediaUploadOutput,
	MessageDeliveryMode,
	MessagePart,
	MessageSummary,
} from "@tsukaima/contracts";
import { Chip, Textarea } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { client } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { WorkspaceComposerToolbar } from "./workspace-composer-toolbar";
import { WorkspaceQueueBar } from "./workspace-queue-bar";

const MAX_CHARS = 8_000;
const CHAR_WARN_THRESHOLD = 7_500;
const MAX_REFERENCES = 10;

interface UploadedAttachment {
	readonly mediaId: string;
	readonly name: string;
	readonly kind: MediaUploadOutput["kind"];
	readonly mimeType: string;
	readonly sizeBytes: number;
}

function readDraft(key: string): string {
	try {
		return localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

function writeDraft(key: string, value: string): void {
	try {
		if (value.length === 0) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// Storage can be unavailable in private browsing or restricted contexts.
	}
}

function attachmentToPart(item: UploadedAttachment): MessagePart {
	if (item.kind === "image") {
		return {
			mediaId: item.mediaId,
			mimeType: item.mimeType,
			sizeBytes: item.sizeBytes,
			type: "image",
		};
	}
	if (item.kind === "sticker") {
		return {
			mediaId: item.mediaId,
			mimeType: item.mimeType,
			sizeBytes: item.sizeBytes,
			type: "sticker",
		};
	}
	if (item.kind === "audio") {
		return {
			mediaId: item.mediaId,
			mimeType: item.mimeType,
			sizeBytes: item.sizeBytes,
			type: "audio",
		};
	}
	if (item.kind === "video") {
		return {
			mediaId: item.mediaId,
			mimeType: item.mimeType,
			sizeBytes: item.sizeBytes,
			type: "video",
		};
	}
	return {
		fileName: item.name,
		mediaId: item.mediaId,
		mimeType: item.mimeType,
		sizeBytes: item.sizeBytes,
		type: "file",
	};
}

export function WorkspaceComposer({
	sessionId,
	isRunning,
	disabled = false,
	sending,
	modeRequest,
	onSend,
}: {
	readonly sessionId: string;
	readonly isRunning: boolean;
	readonly disabled?: boolean;
	readonly sending: boolean;
	readonly modeRequest?:
		| { readonly mode: "steer" | "interrupt"; readonly nonce: number }
		| undefined;
	readonly onSend: (input: {
		mode: MessageDeliveryMode;
		parts?: MessagePart[];
		references?: { messageId?: string; sessionId: string }[];
		text: string;
	}) => Promise<MessageSummary | undefined>;
}) {
	const draftKey = `tsukaima.webui.draft.${sessionId}`;
	const toast = useToast();
	const { disconnected } = useConnection();
	const [text, setText] = useState(() => readDraft(draftKey));
	const [references, setReferences] = useState<
		Array<{ kind: string; sessionId: string; title: string }>
	>([]);
	const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
	const [uploading, setUploading] = useState(false);
	const [compactMode, setCompactMode] = useState<MessageDeliveryMode>("follow-up");
	const [requestedMode, setRequestedMode] = useState<MessageDeliveryMode | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const inFlightRef = useRef(false);

	useEffect(() => {
		if (!modeRequest) return;
		setRequestedMode(modeRequest.mode);
		setCompactMode(modeRequest.mode);
		containerRef.current?.querySelector("textarea")?.focus();
	}, [modeRequest]);

	useEffect(() => {
		if (!isRunning) {
			setRequestedMode(null);
			setCompactMode("follow-up");
		}
	}, [isRunning]);

	const activeMode: MessageDeliveryMode = isRunning ? (requestedMode ?? compactMode) : "follow-up";

	const updateText = (next: string) => {
		setText(next);
		writeDraft(draftKey, next);
	};

	const setPendingMode = (next: MessageDeliveryMode) => {
		setCompactMode(next);
		setRequestedMode(next);
	};

	const overLimit = text.length > MAX_CHARS;
	const showCounter = text.length > CHAR_WARN_THRESHOLD;
	const trimmed = text.trim();
	const controlsDisabled = disabled || disconnected || sending;
	const canSubmit =
		!controlsDisabled && !uploading && !overLimit && (trimmed.length > 0 || attachments.length > 0);

	const submit = async (
		mode: MessageDeliveryMode,
		overrideText?: string,
		overrideParts?: MessagePart[],
	) => {
		const content = (overrideText ?? text).trim();
		const parts = overrideParts ?? attachments.map(attachmentToPart);
		if (disconnected || disabled || sending || uploading || inFlightRef.current) return;
		if (overrideText === undefined && overLimit) return;
		if (content.length === 0 && parts.length === 0) return;

		const sentRawText = text;
		const sentRefIds = new Set(references.map((ref) => ref.sessionId));
		const sentAttachmentIds = new Set(attachments.map((item) => item.mediaId));
		const finalText = content.length > 0 ? content : attachments.map((a) => a.name).join(", ");
		inFlightRef.current = true;
		try {
			const message = await onSend({
				mode,
				...(parts.length === 0 ? {} : { parts }),
				...(references.length === 0
					? {}
					: { references: references.map((ref) => ({ sessionId: ref.sessionId })) }),
				text: finalText,
			});
			const confirmed =
				message !== undefined &&
				message.deliveryStatus !== "failed" &&
				message.deliveryStatus !== "uncertain";
			if (confirmed) {
				if (overrideText === undefined) {
					setText((current) => {
						const next =
							current === sentRawText
								? ""
								: current.startsWith(sentRawText)
									? current.slice(sentRawText.length)
									: current;
						writeDraft(draftKey, next);
						return next;
					});
					setReferences((current) => current.filter((ref) => !sentRefIds.has(ref.sessionId)));
					setAttachments((current) =>
						current.filter((item) => !sentAttachmentIds.has(item.mediaId)),
					);
				}
				setRequestedMode(null);
				setCompactMode("follow-up");
			}
		} catch {
			// Error toast is emitted by caller; keep draft, references, attachments, and mode intact.
		} finally {
			inFlightRef.current = false;
		}
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key !== "Enter") return;

		if (isRunning && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			void submit("steer");
			return;
		}
		if (!event.shiftKey && !event.altKey) {
			event.preventDefault();
			void submit(activeMode);
		}
	};

	const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.target.files ?? []);
		event.target.value = "";
		if (files.length === 0 || disconnected || disabled) return;

		setUploading(true);
		try {
			for (const file of files) {
				const uploaded = await client.admin.media.upload({
					conversationId: sessionId,
					file,
				});
				setAttachments((current) => [
					...current,
					{
						mediaId: uploaded.mediaId,
						name: file.name,
						kind: uploaded.kind,
						mimeType: uploaded.mimeType,
						sizeBytes: uploaded.sizeBytes,
					},
				]);
			}
		} catch (error) {
			toast.error(m.workspace_composer_attach_failed(), {
				description: errorMessage(error),
			});
		} finally {
			setUploading(false);
		}
	};

	const addReference = (reference: { kind: string; sessionId: string; title: string }) => {
		if (reference.sessionId === sessionId) return;
		setReferences((current) =>
			current.some((entry) => entry.sessionId === reference.sessionId)
				? current
				: [...current, reference].slice(0, MAX_REFERENCES),
		);
	};

	const hasChips = references.length > 0 || attachments.length > 0;
	const placeholder = isRunning
		? m.workspace_composer_running_placeholder()
		: m.composer_placeholder();

	return (
		<div className="shrink-0 bg-background px-6 pb-4 pt-2 max-md:px-3 max-md:pb-3">
			<div ref={containerRef} className="mx-auto w-full max-w-transcript">
				<WorkspaceQueueBar sessionId={sessionId} />

				<div
					className={cn(
						"flex flex-col rounded-xl border bg-card transition-colors duration-120",
						"focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring",
						overLimit ? "border-destructive" : "border-line2",
					)}
				>
					{hasChips ? (
						<div
							role="group"
							aria-label={m.workspace_composer_references_group()}
							className="flex flex-wrap gap-1.5 touch:gap-2 px-3 pt-2.5"
						>
							{references.map((reference) => (
								<Chip
									key={reference.sessionId}
									icon={<AtSign aria-hidden="true" />}
									removeLabel={m.workspace_composer_remove_reference({ name: reference.title })}
									onRemove={() =>
										setReferences((current) =>
											current.filter((entry) => entry.sessionId !== reference.sessionId),
										)
									}
								>
									{reference.title}
								</Chip>
							))}
							{attachments.map((item) => (
								<Chip
									key={item.mediaId}
									icon={
										item.kind === "image" || item.kind === "sticker" ? (
											<ImageIcon aria-hidden="true" />
										) : (
											<FileText aria-hidden="true" />
										)
									}
									removeLabel={m.workspace_composer_remove_attachment({ name: item.name })}
									onRemove={() =>
										setAttachments((current) =>
											current.filter((entry) => entry.mediaId !== item.mediaId),
										)
									}
								>
									{item.name}
								</Chip>
							))}
						</div>
					) : null}

					<Textarea
						value={text}
						onValueChange={updateText}
						onKeyDown={handleKeyDown}
						placeholder={placeholder}
						aria-label={placeholder}
						rows={1}
						autoGrow={{ maxRows: 8 }}
						disabled={disabled}
						invalid={overLimit}
						className="border-0 bg-transparent shadow-none outline-none focus-visible:outline-none"
					/>

					{showCounter ? (
						<div
							className={cn(
								"px-3 pb-1 text-end text-xs tabular-nums",
								overLimit ? "text-destructive" : "text-muted-foreground",
							)}
						>
							{m.workspace_composer_char_count({ count: text.length })}
							{overLimit ? ` — ${m.workspace_composer_too_long()}` : null}
						</div>
					) : null}

					<input
						ref={fileInputRef}
						type="file"
						multiple
						className="sr-only"
						tabIndex={-1}
						aria-hidden="true"
						onChange={(event) => void handleFileChange(event)}
					/>

					<WorkspaceComposerToolbar
						sessionId={sessionId}
						isRunning={isRunning}
						controlsDisabled={controlsDisabled}
						canSubmit={canSubmit}
						sending={sending}
						uploading={uploading}
						activeMode={activeMode}
						fileInputRef={fileInputRef}
						onModeChange={setPendingMode}
						onAddReference={addReference}
						onAppendTranscript={(spoken) =>
							updateText(text.trim().length === 0 ? spoken : `${text.trimEnd()} ${spoken}`)
						}
						onSendVoice={async (payload) => {
							await submit("follow-up", payload.text, payload.parts);
						}}
						onSubmit={(mode) => void submit(mode)}
					/>
				</div>
			</div>
		</div>
	);
}
