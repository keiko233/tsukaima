"use client";

import { ListFilter, Plus, Search } from "lucide-react";
import { useState } from "react";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	IconButton,
	Input,
	Menu,
	MenuContent,
	MenuRadioGroup,
	MenuRadioItem,
	MenuTrigger,
	SegmentedControl,
	SidebarHeader,
} from "@tsukaima/ui";
import { ChatTree, type ChatKindFilter, type ChatStatusFilter } from "./chat-tree";
import { useShellActions } from "./shell-navigation";

export function ChatSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
	const { openPalette } = useShellActions();
	const { disconnected } = useConnection();
	const [search, setSearch] = useState("");
	const [statusFilter, setStatusFilter] = useState<ChatStatusFilter>("active");
	const [kindFilter, setKindFilter] = useState<ChatKindFilter>("all");
	const [newChatOpen, setNewChatOpen] = useState(false);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_chats()}
				actions={
					<>
						<IconButton
							label={m.shell_search()}
							onClick={openPalette}
							size="sm"
							className="md:hidden"
							icon={<Search aria-hidden="true" />}
						/>
						<Menu>
							<MenuTrigger
								render={
									<IconButton
										label={m.chats_filter_label()}
										size="sm"
										icon={<ListFilter aria-hidden="true" />}
									/>
								}
							/>
							<MenuContent align="end" title={m.chats_filter_label()}>
								<MenuRadioGroup
									name="chat-kind-filter"
									value={kindFilter}
									onValueChange={(value) => {
										if (value === "all" || value === "external" || value === "local") {
											setKindFilter(value);
										}
									}}
								>
									<MenuRadioItem value="all">{m.chats_filter_all()}</MenuRadioItem>
									<MenuRadioItem value="external">{m.chats_filter_external()}</MenuRadioItem>
									<MenuRadioItem value="local">{m.chats_filter_local()}</MenuRadioItem>
								</MenuRadioGroup>
							</MenuContent>
						</Menu>
						<IconButton
							label={m.new_chat()}
							size="sm"
							disabled={disconnected}
							icon={<Plus aria-hidden="true" />}
							onClick={() => setNewChatOpen(true)}
						/>
					</>
				}
			>
				<Input
					aria-label={m.chats_search_placeholder()}
					placeholder={m.chats_search_placeholder()}
					value={search}
					onValueChange={setSearch}
					leadingIcon={<Search aria-hidden="true" />}
				/>
				<SegmentedControl<ChatStatusFilter>
					aria-label={m.shell_nav_chats()}
					fullWidth
					size="sm"
					value={statusFilter}
					onValueChange={setStatusFilter}
					options={[
						{ value: "active", label: m.active() },
						{ value: "archived", label: m.filter_archived() },
					]}
				/>
			</SidebarHeader>
			<ChatTree
				statusFilter={statusFilter}
				kindFilter={kindFilter}
				search={search}
				onClearSearch={() => setSearch("")}
				newChatOpen={newChatOpen}
				onNewChatOpenChange={setNewChatOpen}
				onNavigate={onNavigate}
			/>
		</div>
	);
}
