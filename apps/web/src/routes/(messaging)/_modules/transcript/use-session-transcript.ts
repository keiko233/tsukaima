"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useChat } from "@tanstack/ai-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MessagePart } from "@tsukaima/contracts";
import { client, orpc } from "@/lib/api";
import { invalidateMessageLists, upsertMessagesInCache } from "@/lib/message-cache";
import { setHarnessLiveTurn } from "@/lib/tanstack-ai/harness-turn-store";
import { publishSessionStreamEvent } from "@/lib/tanstack-ai/session-stream-bus";
import { createTsukaimaConnection } from "@/lib/tanstack-ai/tsukaima-connection";
import { errorMessage, useToast } from "@/lib/toast";
import { useHarnessSession } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";

export interface SendMessageInput {
	readonly mode: "steer" | "follow-up" | "interrupt";
	readonly parts?: MessagePart[];
	readonly references?: { messageId?: string; sessionId: string }[];
	readonly text: string;
}

export function useSessionTranscript(sessionId: string) {
	const toast = useToast();
	const queryClient = useQueryClient();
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

	useEffect(() => {
		setHarnessLiveTurn(sessionId, harness.liveTurn);
	}, [harness.liveTurn, sessionId]);

	// Clear only when switching sessions or unmounting so updating `liveTurn` does not transiently
	// publish `undefined` and tear down the live transcript projection.
	useEffect(() => {
		return () => setHarnessLiveTurn(sessionId, undefined);
	}, [sessionId]);

	const active = chat.isLoading || chat.sessionGenerating || isLiveRunning;
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [active]);

	const [loadingOlder, setLoadingOlder] = useState(false);
	const [olderError, setOlderError] = useState<string | null>(null);
	const [sendError, setSendError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	const [aborting, setAborting] = useState(false);
	const abortInFlightRef = useRef(false);

	const loadOlder = useCallback(async () => {
		if (loadingOlder) return;
		setLoadingOlder(true);
		setOlderError(null);
		try {
			await chat.loadOlderMessages();
		} catch (error) {
			setOlderError(errorMessage(error));
		} finally {
			setLoadingOlder(false);
		}
	}, [chat, loadingOlder]);

	const afterSent = useCallback(
		async (message: Awaited<ReturnType<typeof client.admin.sessions.send>>) => {
			if (message.deliveryStatus === "failed") {
				toast.error(m.delivery_failed());
			} else if (message.deliveryStatus === "uncertain") {
				toast.error(m.delivery_uncertain());
			}
			upsertMessagesInCache(queryClient, sessionId, [message]);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
				}),
				queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
			]);
		},
		[queryClient, sessionId, toast],
	);

	const send = useCallback(
		async (input: SendMessageInput) => {
			setSending(true);
			setSendError(null);
			try {
				if (!chat.isLoading && !chat.sessionGenerating) {
					const sent = await new Promise<Awaited<ReturnType<typeof client.admin.sessions.send>>>(
						(resolve, reject) => {
							let settled = false;
							void chat
								.sendMessage(input.text, {
									body: {
										mode: input.mode,
										parts: input.parts,
										onSent: (message: Awaited<ReturnType<typeof client.admin.sessions.send>>) => {
											if (settled) return;
											settled = true;
											resolve(message);
											void afterSent(message);
										},
										references: input.references,
									},
								})
								.then(
									() => {
										if (settled) return;
										settled = true;
										reject(new Error(m.toast_message_send_failed()));
									},
									(err: unknown) => {
										if (settled) return;
										settled = true;
										reject(err);
									},
								);
						},
					);
					return sent;
				}
				const message = await client.admin.sessions.send({
					...input,
					sessionId,
					target: "tsukaima",
				});
				await afterSent(message);
				publishSessionStreamEvent(sessionId, "message.received");
				return message;
			} catch (error) {
				const description = errorMessage(error);
				setSendError(description);
				toast.error(m.toast_message_send_failed(), { description });
				throw error;
			} finally {
				setSending(false);
			}
		},
		[afterSent, chat, sessionId, toast],
	);

	const stop = useCallback(async () => {
		if (abortInFlightRef.current) return;
		abortInFlightRef.current = true;
		setAborting(true);
		try {
			const result = await client.admin.sessions.abort({ sessionId });
			chat.stop();
			toast.success(
				result.cancelledPendingOutput ? m.command_abort_done_cancelled() : m.command_abort_done(),
			);
			await Promise.all([
				invalidateMessageLists(queryClient, sessionId),
				queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
				queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
				}),
			]);
		} catch (error) {
			toast.error(m.command_abort_failed(), { description: errorMessage(error) });
		} finally {
			abortInFlightRef.current = false;
			setAborting(false);
		}
	}, [chat, queryClient, sessionId, toast]);

	return {
		aborting,
		active,
		error: chat.error,
		harness,
		hasOlder: chat.hasOlderMessages,
		isHydrating: chat.isHydrating,
		isLoading: chat.isLoading,
		liveTurn,
		loadOlder,
		loadingOlder,
		messages: chat.messages,
		now,
		olderError,
		reload: chat.reload,
		send,
		sendError,
		clearSendError: useCallback(() => setSendError(null), []),
		sending,
		session,
		sessionGenerating: chat.sessionGenerating,
		stop,
	};
}
