"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useChat } from "@tanstack/ai-react";
import { useEffect, useMemo, useState } from "react";
import { orpc } from "@/lib/api";
import { invalidateMessageLists } from "@/lib/message-cache";
import { createTsukaimaConnection } from "@/lib/tanstack-ai/tsukaima-connection";
import { setHarnessLiveTurn } from "@/lib/tanstack-ai/harness-turn-store";
import { publishSessionStreamEvent } from "@/lib/tanstack-ai/session-stream-bus";
import { useHarnessSession } from "@/lib/use-harness-session";
import { m } from "@/paraglide/messages";
import { InlineError } from "../../_modules/shell/primitives";
import { MessageList } from "../../(messaging)/_modules/message-list";

/**
 * Read-only view of a goal's run: the same live steps, tool calls and thinking the chat
 * transcript renders. Steering goes through the goal controls, so there is no composer here.
 */
export function GoalTranscript({ sessionId }: { sessionId: string }) {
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
				queryClient.invalidateQueries({ queryKey: orpc.admin.goals.key() }),
			]);
			publishSessionStreamEvent(sessionId, "run.settled");
		},
	});
	const liveTurn = harness.liveTurn;
	// The chat connection reads the live turn outside React, so mirror it into the shared store.
	useEffect(() => {
		setHarnessLiveTurn(sessionId, liveTurn);
		return () => setHarnessLiveTurn(sessionId, undefined);
	}, [liveTurn, sessionId]);
	const active =
		chat.isLoading ||
		chat.sessionGenerating ||
		(liveTurn !== undefined &&
			(liveTurn.status === "running" || liveTurn.status === "requires_action"));
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [active]);
	const [loadingOlder, setLoadingOlder] = useState(false);

	if (chat.isHydrating && chat.messages.length === 0) {
		return (
			<div className="grid h-full place-items-center text-xs text-muted-foreground">
				{m.loading()}
			</div>
		);
	}
	if (chat.error !== undefined) {
		return (
			<div className="grid h-full place-items-center">
				<InlineError
					message={chat.error.message}
					onRetry={() => void chat.reload()}
					retryLabel={m.retry()}
				/>
			</div>
		);
	}
	return (
		<MessageList
			key={sessionId}
			hasOlder={chat.hasOlderMessages}
			isLoading={chat.isLoading}
			loadingOlder={loadingOlder}
			markdown
			messages={chat.messages}
			now={now}
			onLoadOlder={() => {
				if (loadingOlder) return;
				setLoadingOlder(true);
				void chat.loadOlderMessages().finally(() => setLoadingOlder(false));
			}}
			sessionGenerating={chat.sessionGenerating}
			sessionId={sessionId}
		/>
	);
}
