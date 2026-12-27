"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
	CalendarClock,
	LogOut,
	MessageSquarePlus,
	Monitor,
	Moon,
	Pause,
	ScrollText,
	SquareTerminal,
	Sun,
	Target,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useUnsavedGuard, type PaletteItem } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { authClient, authSessionQueryKey } from "@/lib/auth";
import {
	applyThemePreference,
	getThemePreference,
	subscribeTheme,
	type ThemePreference,
} from "@/lib/theme";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import type { PaletteGroupResult } from "./types";

const THEME_OPTIONS: readonly {
	readonly value: ThemePreference;
	readonly label: () => string;
	readonly Icon: typeof Monitor;
}[] = [
	{ value: "system", label: () => m.shell_palette_appearance_system(), Icon: Monitor },
	{ value: "light", label: () => m.shell_palette_appearance_light(), Icon: Sun },
	{ value: "dark", label: () => m.shell_palette_appearance_dark(), Icon: Moon },
];

export function useCommandsPaletteProvider({
	enabled,
	logsOpen,
	onOpenNewChat,
	onOpenNewGoal,
	onToggleLogs,
}: {
	readonly enabled: boolean;
	readonly logsOpen: boolean;
	readonly onOpenNewChat: () => void;
	readonly onOpenNewGoal: () => void;
	readonly onToggleLogs: () => void;
}): PaletteGroupResult {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const guard = useUnsavedGuard();
	const { disconnected } = useConnection();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const [themePref, setThemePref] = useState<ThemePreference>(getThemePreference);

	useEffect(() => subscribeTheme(() => setThemePref(getThemePreference())), []);

	const openSessionId = pathname.startsWith("/chat/")
		? decodeURIComponent(pathname.slice("/chat/".length).split("/")[0] ?? "")
		: pathname.startsWith("/workspace/")
			? decodeURIComponent(pathname.slice("/workspace/".length).split("/")[0] ?? "")
			: null;

	const openSession = useQuery({
		...orpc.admin.sessions.get.queryOptions({
			input: { sessionId: openSessionId ?? "" },
		}),
		enabled: enabled && openSessionId !== null && openSessionId.length > 0,
	});

	const openSchedules = useQuery({
		...orpc.admin.schedules.list.queryOptions({
			input: {
				limit: 100,
				...(openSessionId ? { sessionId: openSessionId } : {}),
			},
		}),
		enabled: enabled && openSessionId !== null && openSessionId.length > 0,
	});

	const activeSchedules = useMemo(
		() => (openSchedules.data?.schedules ?? []).filter((item) => item.status === "active"),
		[openSchedules.data?.schedules],
	);

	const createWorkspace = useMutation(
		orpc.admin.workspace.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_workspace_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				toast.success(m.toast_workspace_created());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
				void navigate({ params: { sessionId }, to: "/workspace/$sessionId" });
			},
		}),
	);

	const signOut = useMutation({
		mutationFn: async () => {
			const { error } = await authClient.signOut();
			if (error !== null) throw error;
		},
		onError: (error) =>
			toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/login" });
		},
	});

	const pauseSchedule = useMutation(orpc.admin.schedules.pause.mutationOptions());
	const resumeSchedule = useMutation(orpc.admin.schedules.resume.mutationOptions());

	const items = useMemo<PaletteItem[]>(() => {
		const chatTitle = openSession.data?.chat.title ?? null;

		const commands: PaletteItem[] = [
			{
				id: "cmd:new-chat",
				group: "commands",
				icon: <MessageSquarePlus aria-hidden="true" />,
				title: m.shell_palette_new_chat(),
				run: onOpenNewChat,
			},
			{
				id: "cmd:new-workspace",
				group: "commands",
				icon: <SquareTerminal aria-hidden="true" />,
				title: m.shell_palette_new_workspace(),
				disabled: disconnected,
				run: () => createWorkspace.mutate({}),
			},
			{
				id: "cmd:new-schedule",
				group: "commands",
				icon: <CalendarClock aria-hidden="true" />,
				title:
					chatTitle !== null
						? m.shell_palette_new_schedule_for({ chat: chatTitle })
						: m.shell_palette_new_schedule(),
				run: () =>
					void navigate({
						to: "/tasks/schedules",
						search: {
							create: true,
							...(openSessionId ? { sessionId: openSessionId } : {}),
						},
					}),
			},
			{
				id: "cmd:new-goal",
				group: "commands",
				icon: <Target aria-hidden="true" />,
				title: m.shell_palette_new_goal(),
				run: onOpenNewGoal,
			},
		];

		if (chatTitle !== null && activeSchedules.length > 0) {
			const ids = activeSchedules.map((schedule) => schedule.id);
			commands.push({
				id: "cmd:pause-schedules",
				group: "commands",
				icon: <Pause aria-hidden="true" />,
				title: m.shell_palette_pause_schedules({ chat: chatTitle }),
				detail: m.shell_palette_pause_schedules_detail({ count: ids.length }),
				disabled: disconnected,
				run: () => {
					void Promise.all(
						ids.map((scheduleId) => pauseSchedule.mutateAsync({ scheduleId })),
					)
						.then(async () => {
							await queryClient.invalidateQueries({
								queryKey: orpc.admin.schedules.key(),
							});
							toast.show({
								title: m.shell_palette_pause_schedules_done({ count: ids.length }),
								undo: async () => {
									await Promise.all(
										ids.map((scheduleId) => resumeSchedule.mutateAsync({ scheduleId })),
									);
									await queryClient.invalidateQueries({
										queryKey: orpc.admin.schedules.key(),
									});
								},
							});
						})
						.catch((error: unknown) => {
							toast.error(m.shell_palette_action_failed(), {
								description: errorMessage(error),
							});
						});
				},
			});
		}

		commands.push({
			id: "cmd:toggle-logs",
			group: "commands",
			icon: <ScrollText aria-hidden="true" />,
			title: logsOpen ? m.shell_palette_close_logs() : m.shell_palette_open_logs(),
			run: onToggleLogs,
		});

		for (const option of THEME_OPTIONS) {
			if (option.value === themePref) continue;
			const Icon = option.Icon;
			commands.push({
				id: `cmd:theme:${option.value}`,
				group: "commands",
				icon: <Icon aria-hidden="true" />,
				title: option.label(),
				run: () => applyThemePreference(option.value),
			});
		}

		commands.push({
			id: "cmd:sign-out",
			group: "commands",
			icon: <LogOut aria-hidden="true" />,
			title: m.shell_palette_sign_out(),
			disabled: disconnected,
			run: () => guard.run(() => signOut.mutate()),
		});

		return commands;
	}, [
		activeSchedules,
		createWorkspace,
		disconnected,
		guard,
		logsOpen,
		navigate,
		onOpenNewChat,
		onOpenNewGoal,
		onToggleLogs,
		openSession.data?.chat.title,
		openSessionId,
		pauseSchedule,
		queryClient,
		resumeSchedule,
		signOut,
		themePref,
		toast,
	]);

	return { items, loading: false };
}
