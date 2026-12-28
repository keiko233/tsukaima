import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { CircleAlert, LogOut, Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import {
	Button,
	PageHeader,
	PreferenceRow,
	SegmentedControl,
	SettingsGroup,
	Skeleton,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { authClient, authSessionQueryKey } from "@/lib/auth";
import {
	applyLocalePreference,
	getLocalePreference,
	type LocalePreference,
} from "@/lib/locale";
import {
	RUN_CARD_DEFAULTS,
	setRunCardDefault,
	useRunCardDefault,
	type RunCardDefault,
} from "@/lib/run-card-preference";
import {
	applyThemePreference,
	getThemePreference,
	subscribeTheme,
	type ThemePreference,
} from "@/lib/theme";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { m } from "@/paraglide/messages";
import { toLocale } from "@/paraglide/runtime";
import { useMediaQuery } from "../_modules/hooks/use-media-query";

function probeStorageWritable(): boolean {
	try {
		const key = "__tsukaima_storage_probe__";
		window.localStorage.setItem(key, "1");
		window.localStorage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}

function runCardLabel(value: RunCardDefault): string {
	switch (value) {
		case "collapsed":
			return m.settings_browser_run_detail_brief();
		case "current":
			return m.settings_browser_run_detail_standard();
		case "expanded":
			return m.settings_browser_run_detail_detailed();
	}
}

function SettingsAppearancePage() {
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();
	const guard = useUnsavedGuard();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const [localePref, setLocalePref] = useState<LocalePreference>(getLocalePreference);
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	const [storageWarning, setStorageWarning] = useState(false);
	const runCardDefault = useRunCardDefault();

	const sessionQuery = useQuery({
		queryKey: authSessionQueryKey,
		queryFn: async () => {
			const { data, error } = await authClient.getSession();
			if (error !== null) throw error;
			return data;
		},
	});

	const signOut = useMutation({
		mutationFn: async () => {
			const { error } = await authClient.signOut();
			if (error !== null) throw error;
		},
		onError: (error) =>
			toast.error(m.settings_browser_sign_out_failed(), { description: errorMessage(error) }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/login" });
		},
	});

	useEffect(() => subscribeTheme(() => setTheme(getThemePreference())), []);

	const changeTheme = (next: ThemePreference) => {
		setTheme(next);
		if (!probeStorageWritable()) {
			setStorageWarning(true);
			document.documentElement.classList.toggle(
				"dark",
				next === "dark" ||
					(next === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches),
			);
			return;
		}
		setStorageWarning(false);
		applyThemePreference(next);
	};

	const changeLocale = (value: string) => {
		const next: LocalePreference | undefined =
			value === "browser" ? "browser" : toLocale(value);
		if (next === undefined || next === localePref) return;
		setLocalePref(next);
		if (!probeStorageWritable()) {
			setStorageWarning(true);
			return;
		}
		setStorageWarning(false);
		applyLocalePreference(next);
	};

	const changeRunCard = (value: string) => {
		const next = RUN_CARD_DEFAULTS.find((option) => option === value);
		if (next === undefined) return;
		if (!probeStorageWritable()) {
			setStorageWarning(true);
		} else {
			setStorageWarning(false);
		}
		setRunCardDefault(next);
	};

	const user = sessionQuery.data?.user;
	const displayName = user?.name || user?.email || user?.id || "";

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				title={m.shell_settings_browser()}
				meta={[m.settings_browser_meta()]}
				back={
					compact
						? { label: m.shell_nav_settings(), onBack: () => void navigate({ to: "/settings" }) }
						: undefined
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-form flex-col gap-7 pb-8">
					{storageWarning ? (
						<p
							role="status"
							className="inline-flex items-center gap-2 rounded-xl border border-border bg-warning-soft px-4 py-3 text-sm text-ink"
						>
							<CircleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
							<span>{m.settings_browser_storage_error()}</span>
						</p>
					) : null}

					<SettingsGroup title={m.settings_appearance_label()}>
						<PreferenceRow label={m.settings_theme_label()}>
							<SegmentedControl
								size="sm"
								value={theme}
								onValueChange={changeTheme}
								aria-label={m.settings_theme_label()}
								options={[
									{
										value: "system",
										label: (
											<span className="inline-flex items-center gap-1.5">
												<Monitor aria-hidden="true" className="size-3.5" />
												{m.settings_theme_system()}
											</span>
										),
									},
									{
										value: "light",
										label: (
											<span className="inline-flex items-center gap-1.5">
												<Sun aria-hidden="true" className="size-3.5" />
												{m.settings_theme_light()}
											</span>
										),
									},
									{
										value: "dark",
										label: (
											<span className="inline-flex items-center gap-1.5">
												<Moon aria-hidden="true" className="size-3.5" />
												{m.settings_theme_dark()}
											</span>
										),
									},
								]}
							/>
						</PreferenceRow>
						<PreferenceRow label={m.settings_language_label()}>
							<SegmentedControl
								size="sm"
								value={localePref}
								onValueChange={changeLocale}
								aria-label={m.settings_language_label()}
								options={[
									{ value: "browser", label: m.settings_browser_locale_browser() },
									{ value: "zh-cn", label: "中文" },
									{ value: "en", label: "English" },
								]}
							/>
						</PreferenceRow>
						<PreferenceRow
							label={m.settings_browser_run_detail()}
							hint={m.settings_browser_run_detail_hint()}
						>
							<SegmentedControl
								size="sm"
								value={runCardDefault}
								onValueChange={changeRunCard}
								aria-label={m.settings_browser_run_detail()}
								options={[
									{ value: "collapsed", label: runCardLabel("collapsed") },
									{ value: "current", label: runCardLabel("current") },
									{ value: "expanded", label: runCardLabel("expanded") },
								]}
							/>
						</PreferenceRow>
					</SettingsGroup>

					<SettingsGroup title={m.settings_browser_account()}>
						{sessionQuery.isLoading ? (
							<div className="p-4">
								<Skeleton variant="text" count={1} />
							</div>
						) : (
							<PreferenceRow
								label={
									displayName.length > 0
										? m.settings_browser_signed_in_as({ name: displayName })
										: m.settings_browser_account()
								}
							>
								<Button
									size="sm"
									variant="secondary"
									disabled={disconnected || signOut.isPending}
									loading={signOut.isPending}
									leadingIcon={<LogOut aria-hidden="true" />}
									onClick={() => guard.run(() => signOut.mutate())}
								>
									{m.shell_settings_sign_out()}
								</Button>
							</PreferenceRow>
						)}
					</SettingsGroup>
				</div>
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/appearance")({
	component: SettingsAppearancePage,
});
