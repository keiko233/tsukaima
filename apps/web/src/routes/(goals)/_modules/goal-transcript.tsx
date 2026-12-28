"use client";

import { ErrorState, Skeleton } from "@tsukaima/ui";
import { Transcript } from "../../(messaging)/_modules/transcript/transcript";
import { useSessionTranscript } from "../../(messaging)/_modules/transcript/use-session-transcript";

/**
 * Reuses the chats layer's Transcript and useSessionTranscript (P-CH-19).
 * Steering goes through the goal composer, not the chat send path.
 */
export function GoalTranscript({ sessionId }: { readonly sessionId: string }) {
	const transcript = useSessionTranscript(sessionId);

	if (transcript.isHydrating && transcript.messages.length === 0) {
		return (
			<div className="p-6">
				<Skeleton variant="text" count={5} />
			</div>
		);
	}
	if (transcript.error !== undefined) {
		return (
			<div className="grid h-full place-items-center p-6">
				<ErrorState
					variant="row"
					title={transcript.error.message}
					onRetry={() => void transcript.reload()}
				/>
			</div>
		);
	}
	return (
		<Transcript
			sessionId={sessionId}
			markdown
			messages={transcript.messages}
			sessionGenerating={transcript.sessionGenerating}
			isLoading={transcript.isLoading}
			hasOlder={transcript.hasOlder}
			loadingOlder={transcript.loadingOlder}
			olderError={transcript.olderError}
			onLoadOlder={() => void transcript.loadOlder()}
			now={transcript.now}
		/>
	);
}
