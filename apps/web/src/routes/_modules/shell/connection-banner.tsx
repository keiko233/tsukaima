"use client";

import { Banner, Button } from "@tsukaima/ui";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../lib/format";

/** Re-export of the connection flag pages use to disable server-mutating actions while offline (P-SH-17). */
export { useConnection } from "@/lib/use-event-stream";

export function ConnectionBanner() {
	const { disconnected, lastEventAt, retry } = useConnection();
	if (!disconnected) return null;

	const time = lastEventAt !== null ? formatTimestamp(lastEventAt) : "—";

	return (
		<Banner
			tone="warning"
			variant="bar"
			title={m.shell_connection_lost_title()}
			action={
				<Button size="sm" variant="secondary" onClick={retry}>
					{m.shell_connection_retry()}
				</Button>
			}
		>
			{m.shell_connection_lost_body({ time })}
		</Banner>
	);
}
