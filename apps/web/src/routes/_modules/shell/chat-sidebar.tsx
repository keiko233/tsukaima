"use client";

import { Search } from "lucide-react";
import { useState } from "react";
import { IconButton, Input } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { ChatTree } from "./chat-tree";
import { useShellActions } from "./shell-navigation";

type ChatFilter = "active" | "archived" | "all";

const FILTERS: readonly ChatFilter[] = ["active", "archived", "all"];

function filterLabel(filter: ChatFilter): string {
	if (filter === "active") return m.active();
	if (filter === "archived") return m.filter_archived();
	return m.filter_all();
}

export function ChatSidebar({ onNavigate }: { onNavigate: () => void }) {
	const { openPalette } = useShellActions();
	const [search, setSearch] = useState("");
	const [filter, setFilter] = useState<ChatFilter>("active");

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
				<div className="flex items-center justify-between gap-2 md:hidden">
					<h1 className="text-base font-semibold">{m.shell_nav_chats()}</h1>
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						icon={<Search />}
					/>
				</div>
				<Input aria-label={m.search_chats()} placeholder={m.search_chats()} value={search} onValueChange={setSearch} leadingIcon={<Search />} />
				<div className="flex items-center gap-1">
					{FILTERS.map((value) => (
						<button
							key={value}
							type="button"
							aria-pressed={filter === value}
							onClick={() => setFilter(value)}
							className={cn(
								"h-7 rounded-lg px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
								filter === value
									? "bg-line2 text-ink"
									: "text-muted-foreground hover:bg-hover hover:text-ink",
							)}
						>
							{filterLabel(value)}
						</button>
					))}
				</div>
			</div>
			<ChatTree filter={filter} onNavigate={onNavigate} search={search} />
		</div>
	);
}
