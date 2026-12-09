"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useChat } from "@tanstack/ai-react";
import { ChevronLeft, Circle, MessageCircle, PanelRight, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@tsukaima/ui/components/motion/button";
import {
	Resizable,
	ResizableHandle,
	ResizablePanel,
} from "@tsukaima/ui/components/editorial/resizable";
import { client, orpc, type DeliveryStatus } from "@/lib/api";
import { invalidateMessageLists, upsertMessagesInCache } from "@/lib/message-cache";
import { errorMessage, useToast } from "@/lib/toast";
import { workspaceStatusClass, workspaceStatusLabel } from "@/lib/workspace-status";
import { useHarnessSession, type HarnessConnectionHint } from "@/lib/use-harness-session";
import { useLiveBaseline } from "@/lib/live-baseline-store";
import { createTsukaimaConnection } from "@/lib/tanstack-ai/tsukaima-connection";
import { setHarnessLiveTurn } from "@/lib/tanstack-ai/harness-turn-store";
import { publishSessionStreamEvent } from "@/lib/tanstack-ai/session-stream-bus";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useShellNavigation } from "../../_modules/shell/admin-shell";
import { Avatar, InlineError } from "../../_modules/shell/primitives";
import { MessageComposer } from "./message-composer";
import { MessageList } from "./message-list";
import { SessionBaselineBanner } from "./session-baseline-banner";
import {
	SessionInspectorSidebar,
	storedInspectorTab,
	type InspectorTab,
} from "./session-inspector-sidebar";

const CONTEXT_PANEL_KEY = "tsukaima.webui.context-panel";
const INSPECTOR_TAB_KEY = "tsukaima.webui.inspector-tab";

function storedContextOpen(): boolean {
	try {
		return localStorage.getItem(CONTEXT_PANEL_KEY) !== "closed";
	} catch {
		return true;
	}
}

function deliveryNotice(status: DeliveryStatus): string {
	switch (status) {
		case "received":
			return m.delivery_received();
		case "pending":
			return m.delivery_pending();
		case "accepted":
			return m.delivery_accepted();
		case "sent":
			return m.delivery_sent();
		case "failed":
			return m.delivery_failed();
		case "uncertain":
			return m.delivery_uncertain();
	}
}

function chatKindLabel(
	kind: "private" | "group" | "webui" | "workspace" | "task" | "plugin",
): string {
	if (kind === "group") return m.external_group_chat();
	if (kind === "private") return m.external_private_chat();
	if (kind === "workspace") return m.workspace_kind();
	return m.local_chat();
}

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

export function ChatPage({
	sessionId,
	surface = "chat",
}: {
	sessionId: string;
	surface?: "chat" | "workspace";
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { mobile, showSidebar } = useShellNavigation();
	const wideContextPane = useMediaQuery("(min-width: 1024px)");
	const [desktopContextOpen, setDesktopContextOpen] = useState<boolean>(() => storedContextOpen());
	const [drawerContextOpen, setDrawerContextOpen] = useState(false);
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => storedInspectorTab(surface));
	const setSurfaceInspectorTab = (tab: InspectorTab) => {
		if (surface === "workspace") {
			setInspectorTab(
				tab === "model" ||
					tab === "todos" ||
					tab === "sessions" ||
					tab === "data" ||
					tab === "git" ||
					tab === "schedules"
					? tab
					: "context",
			);
			return;
		}
		setInspectorTab(
			tab === "todos" || tab === "sessions" || tab === "data" || tab === "git" ? "context" : tab,
		);
	};
	const liveBaseline = useLiveBaseline(sessionId);
	const connection = useMemo(() => createTsukaimaConnection(sessionId), [sessionId]);
	const chat = useChat({
		connection,
		history: { pageSize: 40 },
		live: true,
		persistence: true,
		threadId: sessionId,
	});
	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const harness = useHarnessSession(session.data?.harness, {
		onTurnSettled: async () => {
			await Promise.all([
				invalidateMessageLists(queryClient, sessionId),
				queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
				}),
			]);
			publishSessionStreamEvent(sessionId, "run.settled");
		},
	});
	const liveTurn = harness.liveTurn;
	const isLiveRunning =
		liveTurn !== undefined &&
		(liveTurn.status === "running" || liveTurn.status === "requires_action");
	// Mirror the page's turn projection into the module-scoped store the chat connection reads
	// outside React. Clearing on unmount/session switch prevents a stale live row.
	useEffect(() => {
		setHarnessLiveTurn(sessionId, harness.liveTurn);
		return () => setHarnessLiveTurn(sessionId, undefined);
	}, [harness.liveTurn, sessionId]);
	const active = chat.isLoading || chat.sessionGenerating || isLiveRunning;
	// The live run's elapsed label is a wall clock, not the render time of a message. Tick it only
	// while a turn is active so an idle transcript never re-renders.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [active]);
	useEffect(() => {
		try {
			localStorage.setItem(CONTEXT_PANEL_KEY, desktopContextOpen ? "open" : "closed");
		} catch {
			// Ignore storage errors in restricted environments.
		}
	}, [desktopContextOpen]);
	useEffect(() => {
		try {
			localStorage.setItem(`${INSPECTOR_TAB_KEY}.${surface}`, inspectorTab);
		} catch {
			// Ignore storage errors in restricted environments.
		}
	}, [inspectorTab, surface]);
	useEffect(() => {
		setDrawerContextOpen(false);
	}, [sessionId, wideContextPane]);

	const contextOpen = wideContextPane ? desktopContextOpen : drawerContextOpen;
	const toggleContextPanel = () => {
		if (wideContextPane) {
			setDesktopContextOpen((current) => !current);
		} else {
			setDrawerContextOpen((current) => !current);
		}
	};

	const workspace = useQuery({
		...orpc.admin.workspace.get.queryOptions({ input: { sessionId } }),
		enabled: surface === "workspace",
		refetchInterval: surface === "workspace" ? 5_000 : false,
	});
	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const [loadingOlder, setLoadingOlder] = useState(false);

	const afterSent = async (message: Awaited<ReturnType<typeof client.admin.sessions.send>>) => {
		const notice = deliveryNotice(message.deliveryStatus);
		if (message.deliveryStatus === "failed") toast.error(notice);
		else if (
			message.deliveryStatus === "accepted" ||
			message.deliveryStatus === "sent" ||
			message.deliveryStatus === "received"
		) {
			toast.success(notice);
		} else {
			toast.info(notice);
		}
		upsertMessagesInCache(queryClient, sessionId, [message]);
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
			}),
			queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
			...(surface === "workspace"
				? [
						queryClient.invalidateQueries({
							queryKey: orpc.admin.workspace.key(),
						}),
					]
				: []),
		]);
	};

	const handleSend = async (input: {
		mode: "steer" | "follow-up" | "interrupt";
		references?: { messageId?: string; sessionId: string }[];
		text: string;
	}) => {
		try {
			if (!chat.isLoading && !chat.sessionGenerating) {
				// Idle: let the chat client own the turn so its stream hydrates the new run.
				// Resolve as soon as the server accepts the row (`onSent`), not when the stream
				// finishes, so the composer can clear its draft immediately.
				const sent = await new Promise<
					Awaited<ReturnType<typeof client.admin.sessions.send>> | undefined
				>((resolve, reject) => {
					void chat
						.sendMessage(input.text, {
							body: {
								mode: input.mode,
								onSent: (message: Awaited<ReturnType<typeof client.admin.sessions.send>>) => {
									resolve(message);
									void afterSent(message);
								},
								references: input.references,
							},
						})
						.then(() => resolve(undefined), reject);
				});
				return (
					sent ?? {
						contentText: input.text,
						deliveryMode: input.mode,
						deliveryStatus: "accepted" as const,
						direction: "outbound" as const,
						durableEntryId: null,
						id: `local:${Date.now()}`,
						kind: "webui",
						occurredAt: new Date().toISOString(),
						parts: [{ text: input.text, type: "text" as const }],
						platformMessageId: null,
						replyToMessageId: null,
						runId: null,
						segmentIndex: null,
						seq: 0,
						senderDisplayName: "",
						senderExternalId: "webui-admin",
						senderKind: "system" as const,
						triggerClassification: "direct" as const,
					}
				);
			}
			// Busy: steer/follow-up/interrupt are server-side delivery modes. Sending through the
			// chat client would queue the message in browser memory (`whenBusy: 'queue'`) until the
			// current run settles, which defeats the mode. Bypass it and hit the API immediately.
			const message = await client.admin.sessions.send({
				...input,
				sessionId,
				target: "tsukaima",
			});
			await afterSent(message);
			publishSessionStreamEvent(sessionId, "message.received");
			return message;
		} catch (error) {
			toast.error(m.toast_message_send_failed(), { description: errorMessage(error) });
			throw error;
		}
	};

	const handleAbort = () => {
		chat.stop();
		void queryClient.invalidateQueries({
			queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
		});
	};

	const loadOlder = async () => {
		if (loadingOlder) return;
		setLoadingOlder(true);
		try {
			await chat.loadOlderMessages();
		} finally {
			setLoadingOlder(false);
		}
	};

	const detail = session.data;
	const workspaceDetail = workspace.data;
	const externalEligible =
		detail !== null &&
		detail !== undefined &&
		(detail.chat.kind === "private" || detail.chat.kind === "group") &&
		detail.chat.platformConversationId !== null;
	const channelConnected =
		diagnostics.data?.channels.some(
			(channel) => channel.id === detail?.channelId && channel.connected,
		) ?? false;
	const archived = detail?.status === "archived";

	if (session.isPending) {
		return (
			<div className="grid h-full place-items-center text-[12px] text-muted-foreground">
				{m.loading()}
			</div>
		);
	}
	if (session.isError) {
		return (
			<div className="grid h-full place-items-center">
				<InlineError
					message={session.error.message}
					onRetry={() => void session.refetch()}
					retryLabel={m.retry()}
				/>
			</div>
		);
	}
	if (detail === null || detail === undefined) {
		return (
			<div className="grid h-full place-items-center px-6 text-center text-[12px] text-muted-foreground">
				{m.session_not_found()}
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col">
			<header className="flex h-12 min-h-12 shrink-0 items-center gap-2 border-b border-border px-2.5 sm:px-3.5">
				{mobile ? (
					<Button
						variant="ghost"
						size="icon"
						onClick={showSidebar}
						aria-label={m.topbar_back_to_sidebar()}
						className="size-7 rounded-md"
					>
						<ChevronLeft className="size-4" />
					</Button>
				) : null}
				<Avatar
					className="size-7 [&_svg]:size-3.5 text-[11px]"
					kind={
						detail.chat.kind === "group"
							? "group"
							: detail.chat.kind === "webui"
								? "webui"
								: detail.chat.kind === "workspace"
									? "webui"
									: "human"
					}
					name={detail.title}
				/>
				<div className="flex min-w-0 flex-1 items-baseline gap-2 text-[11px] text-muted-foreground">
					<h1 className="min-w-0 shrink truncate font-serif text-[17px] leading-6 text-ink">
						{detail.title}
					</h1>
					{detail.isReceiving &&
					(detail.chat.kind === "private" || detail.chat.kind === "group") ? (
						<span className="shrink-0 font-mono text-[10px] tracking-[0.14em] text-accent-ink uppercase">
							{m.receiving()}
						</span>
					) : null}
					{archived ? (
						<span className="shrink-0 font-mono text-[10px] tracking-[0.14em] text-muted-foreground uppercase">
							{m.archived()}
						</span>
					) : null}
					{surface === "workspace" ? (
						<span className="shrink-0 font-mono text-[10px] tracking-[0.14em] text-violet uppercase">
							{workspaceDetail?.workspace.workspaceKind === "sandbox"
								? m.workspace_sandbox_badge()
								: workspaceDetail?.workspace.workspaceKind === "maintenance"
									? m.workspace_maintenance_badge()
									: m.workspace_kind()}
						</span>
					) : null}
					<span aria-hidden="true" className="hidden text-faint sm:inline">
						·
					</span>
					<span className="hidden min-w-0 truncate font-mono text-[11px] sm:inline">
						{detail.chat.title}
					</span>
					<span aria-hidden="true" className="hidden text-faint md:inline">
						·
					</span>
					<span className="hidden shrink-0 text-[11px] md:inline">
						{chatKindLabel(detail.chat.kind)}
					</span>
					{detail.channelId ? (
						<>
							<span aria-hidden="true" className="hidden text-faint xl:inline">
								·
							</span>
							<span className="hidden min-w-0 truncate font-mono text-[11px] xl:inline">
								{detail.channelId}
							</span>
						</>
					) : null}
					{externalEligible ? (
						<span
							className={cn(
								"ml-1 inline-flex shrink-0 items-center gap-1 font-mono text-[11px]",
								channelConnected ? "text-sage" : "text-destructive",
							)}
						>
							<Circle className="size-1.5 fill-current" />
							<span className="hidden sm:inline">
								{channelConnected ? m.connect_connected() : m.connect_disconnected()}
							</span>
						</span>
					) : null}
					{detail.harness !== undefined ? (
						<span
							className={cn(
								"ml-1 inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px]",
								harness.connection === "open"
									? "text-sage"
									: harness.connection === "reconnecting"
										? "text-warning"
										: "text-muted-foreground",
							)}
						>
							<Circle className="size-1.5 fill-current" />
							<span className="hidden md:inline">
								{harnessConnectionLabel(harness.connection, harness.statusHint)}
							</span>
						</span>
					) : null}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{surface === "workspace" ? (
						<Button
							type="button"
							variant={active ? "danger" : "ghost"}
							size="xs"
							disabled={!active}
							aria-label={m.command_abort_action()}
							title={m.command_abort_action()}
							onClick={handleAbort}
						>
							<Square aria-hidden="true" className="size-3.5" />
						</Button>
					) : null}
					<Button
						type="button"
						variant={contextOpen ? "secondary" : "ghost"}
						size="xs"
						className="h-7 shrink-0 gap-1 rounded-md px-1.5"
						aria-pressed={contextOpen}
						aria-label={m.inspector_action()}
						title={m.inspector_action()}
						onClick={toggleContextPanel}
					>
						<PanelRight className="size-3.5" />
						{active ? (
							<span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-warning" />
						) : null}
					</Button>
				</div>
			</header>

			<Resizable
				orientation="horizontal"
				autoSaveId="tsukaima.webui.session-inspector-width"
				className="min-h-0 flex-1"
			>
				<ResizablePanel id="session-content" minSize="320px" className="flex min-w-0 flex-col">
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						{archived ? (
							<div className="border-b border-border px-3.5 py-1.5 text-[11px] text-muted-foreground">
								{m.session_archived_notice()}
							</div>
						) : null}
						{surface === "workspace" &&
						workspaceDetail !== undefined &&
						workspaceDetail !== null ? (
							<div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3.5 py-1.5 font-mono text-[11px] text-muted-foreground">
								<span>
									{m.workspace_task()}:{" "}
									<span
										className={cn(
											"rounded px-1.5 py-0.5 font-medium",
											workspaceStatusClass(workspaceDetail.workspace.taskStatus),
										)}
									>
										{workspaceStatusLabel(workspaceDetail.workspace.taskStatus)}
									</span>
								</span>
								{workspaceDetail.workspace.workspaceKind === "sandbox" ||
								workspaceDetail.workspace.workspaceKind === "maintenance" ? null : (
									<>
										<span className="min-w-0 truncate">
											{m.workspace_repo()}:{" "}
											<span className="font-mono text-foreground">
												{workspaceDetail.workspace.repositoryRoot}
											</span>
										</span>
										<span>
											{m.workspace_proposals()}: {workspaceDetail.proposals.length}
										</span>
									</>
								)}
								{workspaceDetail.workspace.taskId !== null ? (
									<span className="font-mono text-muted-foreground/70">
										{workspaceDetail.workspace.taskId}
									</span>
								) : null}
								{workspaceDetail.workspace.tags.length > 0 ? (
									<span className="flex items-center gap-1">
										{workspaceDetail.workspace.tags.map((tag) => (
											<span key={tag} className="border-b border-border text-[11px]">
												{tag}
											</span>
										))}
									</span>
								) : null}
							</div>
						) : null}

						<div className="relative flex min-h-0 flex-1 flex-col">
							<SessionBaselineBanner baseline={liveBaseline ?? detail.baseline} />
							{/* The banner is in flow above the transcript, so the scroller must grow into
							    the remaining height instead of taking the full parent height and pushing its
							    end below the clipped shell. */}
							<div className="relative min-h-0 flex-1">
								{chat.isHydrating && chat.messages.length === 0 ? (
									<div className="grid h-full place-items-center text-sm text-muted-foreground">
										{m.loading()}
									</div>
								) : chat.error !== undefined ? (
									<div className="grid h-full place-items-center">
										<InlineError
											message={chat.error.message}
											onRetry={() => void chat.reload()}
											retryLabel={m.retry()}
										/>
									</div>
								) : (
									<MessageList
										key={sessionId}
										hasOlder={chat.hasOlderMessages}
										isLoading={chat.isLoading}
										loadingOlder={loadingOlder}
										markdown={surface === "workspace"}
										messages={chat.messages}
										now={now}
										onLoadOlder={() => void loadOlder()}
										sessionGenerating={chat.sessionGenerating}
										sessionId={sessionId}
									/>
								)}
							</div>
						</div>

						{archived || surface !== "workspace" ? null : (
							<MessageComposer
								key={detail.id}
								disabled={detail.chat.status !== "active"}
								onSend={handleSend}
								sending={chat.isLoading}
								sessionId={detail.id}
							/>
						)}
					</div>
				</ResizablePanel>

				{wideContextPane && desktopContextOpen ? (
					<>
						<ResizableHandle
							aria-label={m.inspector_resize()}
							className="-mx-[2px] w-[5px] cursor-col-resize bg-transparent outline-none transition-colors hover:bg-[var(--accent-ink)]/25 focus-visible:bg-[var(--accent-ink)]/35"
						/>
						<ResizablePanel
							id="session-inspector"
							defaultSize="280px"
							minSize="232px"
							maxSize="420px"
							className="min-w-0"
						>
							<aside
								aria-label={m.inspector_title()}
								className="h-full min-w-0 border-l border-border bg-sidebar"
							>
								<SessionInspectorSidebar
									activeTab={inspectorTab}
									isRunning={active}
									onClose={() => setDesktopContextOpen(false)}
									onTabChange={setSurfaceInspectorTab}
									session={detail}
									surface={surface}
									workspace={workspaceDetail}
								/>
							</aside>
						</ResizablePanel>
					</>
				) : null}
			</Resizable>

			{!wideContextPane && drawerContextOpen ? (
				<div className="fixed inset-0 z-40 flex justify-end">
					<button
						type="button"
						aria-label={m.inspector_close()}
						onClick={() => setDrawerContextOpen(false)}
						className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
					/>
					<aside
						aria-label={m.inspector_title()}
						className="relative z-10 h-full w-[320px] max-w-[90vw] border-l border-border bg-sidebar shadow-xl"
					>
						<SessionInspectorSidebar
							activeTab={inspectorTab}
							isRunning={active}
							onClose={() => setDrawerContextOpen(false)}
							onTabChange={setSurfaceInspectorTab}
							session={detail}
							surface={surface}
							workspace={workspaceDetail}
						/>
					</aside>
				</div>
			) : null}
		</div>
	);
}

export function ChatEmptyState() {
	const { mobile, showSidebar } = useShellNavigation();
	return (
		<div className="grid h-full place-items-center px-6">
			<div className="flex max-w-xs flex-col items-center border-t border-border pt-6 text-center">
				<MessageCircle className="size-5 text-faint" aria-hidden="true" />
				<h1 className="mt-3 font-serif text-xl text-ink">{m.welcome_title()}</h1>
				<p className="mt-1 text-[12px] leading-5 text-muted-foreground">
					{m.welcome_description()}
				</p>
				{mobile ? (
					<Button variant="outline" size="sm" className="mt-4" onClick={showSidebar}>
						{m.topbar_back_to_sidebar()}
					</Button>
				) : null}
			</div>
		</div>
	);
}
