"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import {
	Button,
	CommandPalette,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Field,
	Input,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { useChatsPaletteProvider } from "./providers/chats";
import { useCommandsPaletteProvider } from "./providers/commands";
import { useContactsPaletteProvider } from "./providers/contacts";
import { useLibraryPaletteProvider } from "./providers/library";
import { useSettingsPaletteProvider } from "./providers/settings";
import { useTasksPaletteProvider } from "./providers/tasks";

const DEBOUNCE_MS = 150;

export function CommandPaletteHost({
	open,
	onOpenChange,
	logsOpen,
	onToggleLogs,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly logsOpen: boolean;
	readonly onToggleLogs: () => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [query, setQuery] = useState("");
	const [debouncedQuery, setDebouncedQuery] = useState("");
	const [newChatOpen, setNewChatOpen] = useState(false);
	const [chatTitle, setChatTitle] = useState("");
	const [sessionTitle, setSessionTitle] = useState("");
	const [runScheduleTarget, setRunScheduleTarget] = useState<{
		readonly id: string;
		readonly title: string;
	} | null>(null);

	useEffect(() => {
		if (!open) {
			setQuery("");
			setDebouncedQuery("");
			return;
		}
		const timer = setTimeout(() => setDebouncedQuery(query), DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [open, query]);

	const createChat = useMutation(
		orpc.admin.chats.createLocal.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_new_chat_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				setNewChatOpen(false);
				setChatTitle("");
				setSessionTitle("");
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				]);
				void navigate({ params: { sessionId }, to: "/chat/$sessionId" });
			},
		}),
	);

	const runScheduleNow = useMutation(
		orpc.admin.schedules.runNow.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() });
			},
		}),
	);

	const chats = useChatsPaletteProvider(debouncedQuery, open);
	const contacts = useContactsPaletteProvider(debouncedQuery, open);
	const tasks = useTasksPaletteProvider(debouncedQuery, open, setRunScheduleTarget);
	const settings = useSettingsPaletteProvider(debouncedQuery);
	const library = useLibraryPaletteProvider(debouncedQuery, open);
	const commands = useCommandsPaletteProvider({
		enabled: open,
		logsOpen,
		onOpenNewChat: () => setNewChatOpen(true),
		onToggleLogs,
	});

	const items = useMemo(
		() => [
			...chats.items,
			...contacts.items,
			...tasks.items,
			...settings.items,
			...library.items,
			...commands.items,
		],
		[chats.items, commands.items, contacts.items, library.items, settings.items, tasks.items],
	);

	const loading =
		chats.loading || contacts.loading || tasks.loading || library.loading;

	return (
		<>
			<CommandPalette
				open={open}
				onOpenChange={onOpenChange}
				query={query}
				onQueryChange={setQuery}
				items={items}
				loading={loading}
			/>

			<Dialog open={newChatOpen} onOpenChange={setNewChatOpen}>
				<DialogContent
					title={m.shell_palette_new_chat_title()}
					dismissible={!createChat.isPending}
					footer={
						<>
							<Button variant="ghost" onClick={() => setNewChatOpen(false)}>
								{m.shell_palette_new_chat_cancel()}
							</Button>
							<Button
								variant="primary"
								loading={createChat.isPending}
								disabled={chatTitle.trim().length === 0 || createChat.isPending}
								onClick={() => {
									const nextTitle = chatTitle.trim();
									const nextSession = sessionTitle.trim() || nextTitle;
									createChat.mutate({ title: nextTitle, sessionTitle: nextSession });
								}}
							>
								{m.shell_palette_new_chat_create()}
							</Button>
						</>
					}
				>
					<Field label={m.shell_palette_new_chat_name()}>
						<Input value={chatTitle} onValueChange={setChatTitle} autoFocus />
					</Field>
					<Field label={m.shell_palette_new_chat_session_name()}>
						<Input value={sessionTitle} onValueChange={setSessionTitle} />
					</Field>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={runScheduleTarget !== null}
				onOpenChange={(next) => {
					if (!next) setRunScheduleTarget(null);
				}}
				tone="primary"
				title={
					runScheduleTarget
						? m.shell_palette_action_run_now_title({ title: runScheduleTarget.title })
						: ""
				}
				description={m.shell_palette_action_run_now_body()}
				confirmLabel={m.shell_palette_action_run_now_confirm()}
				onConfirm={async () => {
					if (runScheduleTarget === null) return;
					await runScheduleNow.mutateAsync({ scheduleId: runScheduleTarget.id });
				}}
			/>
		</>
	);
}
