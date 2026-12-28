"use client";

import type { InboxHandled } from "@tsukaima/contracts";
import { KeyValue } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { InboxDetailShell } from "./inbox-detail-shared";
import {
	inboxContextLabel,
	inboxHandledOutcomeLabel,
	inboxHandledTitle,
	type InboxKindFilter,
} from "./inbox-helpers";

export function InboxDetailHandled({
	entry,
	focusHeadingToken,
	kindFilter,
}: {
	readonly entry: InboxHandled;
	readonly focusHeadingToken?: string;
	readonly kindFilter: InboxKindFilter;
}) {
	const contextText = inboxContextLabel(entry.context);

	return (
		<InboxDetailShell
			title={inboxHandledTitle(entry)}
			meta={[...(contextText ? [contextText] : []), formatDateTime(entry.handledAt)]}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			<KeyValue
				items={[
					{
						id: "outcome",
						label: m.inbox_handled_field_outcome(),
						value: inboxHandledOutcomeLabel(entry.outcome),
					},
					{
						id: "time",
						label: m.inbox_handled_field_time(),
						value: formatDateTime(entry.handledAt),
					},
				]}
			/>
		</InboxDetailShell>
	);
}
