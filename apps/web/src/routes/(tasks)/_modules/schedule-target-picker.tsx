"use client";

import { useQuery } from "@tanstack/react-query";
import { Input } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { useMemo, useState } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";

export function TargetPicker({ onChange, value }: { onChange: (value: string) => void; value: string }) {
	const [search, setSearch] = useState("");
	const sessions = useQuery(
		orpc.admin.sessions.search.queryOptions({ input: { limit: 20, query: search } }),
	);
	const inList = (sessions.data ?? []).some((session) => session.id === value);
	const selectedSession = useQuery({
		...orpc.admin.sessions.get.queryOptions({ input: { sessionId: value } }),
		enabled: value.length > 0 && !inList,
	});
	const rows = useMemo(() => {
		const list = sessions.data ?? [];
		if (value.length === 0 || inList || !selectedSession.data) return list;
		return [
			{
				id: selectedSession.data.id,
				title: selectedSession.data.title,
				kind: selectedSession.data.kind,
			},
			...list,
		];
	}, [inList, selectedSession.data, sessions.data, value]);
	return (
		<div className="space-y-1.5">
			<Input aria-label={m.tasks_target_placeholder()} placeholder={m.tasks_target_placeholder()} value={search} onValueChange={setSearch} />
			<div className="max-h-32 divide-y divide-border overflow-y-auto border-y border-border">
				{rows.length === 0 ? (
					<p className="px-2 py-2 text-xs text-muted-foreground">{m.tasks_no_targets()}</p>
				) : (
					rows.map((session) => (
						<button
							key={session.id}
							type="button"
							aria-pressed={value === session.id}
							onClick={() => onChange(session.id)}
							className={cn(
								"flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left text-xs outline-none hover:bg-hover",
								value === session.id && "bg-accent-soft",
							)}
						>
							<span className="min-w-0 truncate">{session.title}</span>
							<span className="shrink-0 text-xs text-muted-foreground">{session.kind}</span>
						</button>
					))
				)}
			</div>
		</div>
	);
}
