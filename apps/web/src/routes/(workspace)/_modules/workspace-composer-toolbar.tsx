"use client";

import { useQuery } from "@tanstack/react-query";
import {
	ArrowUp,
	AtSign,
	ChevronDown,
	ListEnd,
	Paperclip,
	Search,
	Zap,
} from "lucide-react";
import { useState, type RefObject } from "react";
import type { MessageDeliveryMode, MessagePart } from "@tsukaima/contracts";
import {
	Button,
	Chip,
	ErrorState,
	IconButton,
	Input,
	Kbd,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Skeleton,
	Spinner,
	TextLink,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { VoiceComposerButton } from "./voice-composer-button";

export function WorkspaceComposerToolbar({
	sessionId,
	isRunning,
	controlsDisabled,
	canSubmit,
	sending,
	uploading,
	requestedMode,
	compactMode,
	fileInputRef,
	onCompactModeChange,
	onAddReference,
	onAppendTranscript,
	onSendVoice,
	onSubmit,
}: {
	readonly sessionId: string;
	readonly isRunning: boolean;
	readonly controlsDisabled: boolean;
	readonly canSubmit: boolean;
	readonly sending: boolean;
	readonly uploading: boolean;
	readonly requestedMode: MessageDeliveryMode | null;
	readonly compactMode: MessageDeliveryMode;
	readonly fileInputRef: RefObject<HTMLInputElement | null>;
	readonly onCompactModeChange: (next: MessageDeliveryMode) => void;
	readonly onAddReference: (ref: { kind: string; sessionId: string; title: string }) => void;
	readonly onAppendTranscript: (spoken: string) => void;
	readonly onSendVoice: (payload: { parts: MessagePart[]; text: string }) => Promise<void>;
	readonly onSubmit: (mode: MessageDeliveryMode) => void;
}) {
	const [referenceOpen, setReferenceOpen] = useState(false);
	const [referenceQuery, setReferenceQuery] = useState("");

	const referenceSearch = useQuery({
		...orpc.admin.sessions.search.queryOptions({
			input: {
				...(referenceQuery.trim().length === 0 ? {} : { query: referenceQuery.trim() }),
				limit: 12,
			},
		}),
		enabled: referenceOpen,
	});

	const compactModeLabel =
		compactMode === "steer"
			? m.delivery_mode_steer()
			: compactMode === "interrupt"
				? m.delivery_mode_interrupt()
				: m.workspace_composer_compact_mode();

	const primaryLabel = isRunning
		? requestedMode === "interrupt"
			? m.workspace_composer_interrupt_send()
			: requestedMode === "steer"
				? m.workspace_composer_steer()
				: m.workspace_composer_queue()
		: m.workspace_composer_send();

	return (
		<div className="flex items-center justify-between gap-2 px-2 pb-2">
			<div className="flex min-w-0 items-center gap-0.5">
				<Popover open={referenceOpen} onOpenChange={setReferenceOpen}>
					<PopoverTrigger
						render={
							<IconButton
								size="sm"
								label={m.workspace_reference_insert()}
								disabled={controlsDisabled}
								icon={<AtSign aria-hidden="true" />}
							/>
						}
					/>
					<PopoverContent side="top" align="start" className="w-72 p-2">
						<Input
							type="search"
							autoFocus
							value={referenceQuery}
							onValueChange={setReferenceQuery}
							aria-label={m.composer_reference_placeholder()}
							placeholder={m.composer_reference_placeholder()}
							leadingIcon={<Search aria-hidden="true" />}
						/>
						<div className="mt-2 max-h-56 overflow-y-auto">
							{referenceSearch.isPending ? (
								<Skeleton variant="text" count={3} />
							) : referenceSearch.isError ? (
								<ErrorState
									variant="row"
									title={referenceSearch.error.message}
									onRetry={() => void referenceSearch.refetch()}
								/>
							) : (referenceSearch.data ?? []).length === 0 ? (
								<p className="px-2 py-3 text-xs text-muted-foreground">
									{m.workspace_references_empty()}
								</p>
							) : (
								<ul className="flex flex-col gap-0.5">
									{(referenceSearch.data ?? []).map((item) => (
										<li key={item.id}>
											<Button
												size="sm"
												variant="ghost"
												fullWidth
												disabled={item.id === sessionId}
												className="justify-between"
												onClick={() => {
													onAddReference({
														kind: item.kind,
														sessionId: item.id,
														title: item.title,
													});
													setReferenceOpen(false);
													setReferenceQuery("");
												}}
											>
												<span className="min-w-0 truncate">{item.title}</span>
												<span className="shrink-0 text-xs text-muted-foreground">{item.kind}</span>
											</Button>
										</li>
									))}
								</ul>
							)}
						</div>
					</PopoverContent>
				</Popover>

				<IconButton
					size="sm"
					label={m.workspace_composer_attach()}
					disabled={controlsDisabled || uploading}
					icon={
						uploading ? (
							<Spinner size={14} label={m.workspace_composer_uploading()} />
						) : (
							<Paperclip aria-hidden="true" />
						)
					}
					onClick={() => fileInputRef.current?.click()}
				/>

				<VoiceComposerButton
					disabled={controlsDisabled}
					onAppendTranscript={onAppendTranscript}
					onSendVoice={onSendVoice}
				/>

				{isRunning ? (
					<div className="ms-1 hidden max-md:inline-flex">
						<Menu>
							<MenuTrigger
								render={
									<Chip icon={<ListEnd aria-hidden="true" />} disabled={controlsDisabled}>
										{compactModeLabel}
									</Chip>
								}
							/>
							<MenuContent side="top" align="start" title={m.workspace_composer_send_options()}>
								<MenuItem
									icon={<ListEnd aria-hidden="true" />}
									onSelect={() => onCompactModeChange("follow-up")}
								>
									<div className="flex flex-col">
										<span>{m.delivery_mode_follow_up()}</span>
										<span className="text-xs text-muted-foreground">
											{m.delivery_mode_follow_up_hint()}
										</span>
									</div>
								</MenuItem>
								<MenuItem
									icon={<ArrowUp aria-hidden="true" />}
									onSelect={() => onCompactModeChange("steer")}
								>
									<div className="flex flex-col">
										<span>{m.delivery_mode_steer()}</span>
										<span className="text-xs text-muted-foreground">
											{m.delivery_mode_steer_hint()}
										</span>
									</div>
								</MenuItem>
								<MenuItem
									icon={<Zap aria-hidden="true" />}
									onSelect={() => onCompactModeChange("interrupt")}
								>
									<div className="flex flex-col">
										<span>{m.delivery_mode_interrupt()}</span>
										<span className="text-xs text-muted-foreground">
											{m.delivery_mode_interrupt_hint()}
										</span>
									</div>
								</MenuItem>
							</MenuContent>
						</Menu>
					</div>
				) : null}
			</div>

			<div className="flex shrink-0 items-center gap-2">
				{isRunning ? (
					<div className="hidden items-center gap-1.5 md:inline-flex">
						<Kbd keys="Ctrl Enter" />
						<TextLink disabled={!canSubmit} onClick={() => onSubmit("steer")}>
							{m.workspace_composer_steer()}
						</TextLink>
					</div>
				) : null}

				<div className="flex items-center gap-0.5">
					<Button
						size="sm"
						variant="primary"
						loading={sending}
						disabled={!canSubmit}
						leadingIcon={<ArrowUp aria-hidden="true" />}
						onClick={() => onSubmit(isRunning ? (requestedMode ?? compactMode) : "follow-up")}
					>
						<span className="max-md:hidden">{primaryLabel}</span>
					</Button>
					{isRunning ? (
						<Menu>
							<MenuTrigger
								render={
									<IconButton
										size="sm"
										label={m.workspace_composer_send_options()}
										disabled={!canSubmit}
										icon={<ChevronDown aria-hidden="true" />}
									/>
								}
							/>
							<MenuContent side="top" align="end" title={m.workspace_composer_send_options()}>
								<MenuItem
									icon={<ListEnd aria-hidden="true" />}
									onSelect={() => onSubmit("follow-up")}
								>
									{m.workspace_composer_queue()}
								</MenuItem>
								<MenuItem
									icon={<ArrowUp aria-hidden="true" />}
									onSelect={() => onSubmit("steer")}
								>
									{m.workspace_composer_steer()}
								</MenuItem>
								<MenuItem
									icon={<Zap aria-hidden="true" />}
									onSelect={() => onSubmit("interrupt")}
								>
									{m.workspace_composer_interrupt_send()}
								</MenuItem>
							</MenuContent>
						</Menu>
					) : null}
				</div>
			</div>
		</div>
	);
}
