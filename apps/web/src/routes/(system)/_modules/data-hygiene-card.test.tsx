import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactNode } from "react";
import type { DataHygieneState } from "@tsukaima/contracts";

// Spread the real module: a partial mock breaks every other router import that shares it.
const actualRouter = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({
		children,
		params,
		to,
		...props
	}: {
		children: React.ReactNode;
		params?: { sessionId: string };
		to?: string;
	}) =>
		createElement(
			"a",
			{
				...props,
				href:
					to === undefined
						? undefined
						: params?.sessionId === undefined
							? to
							: to.replace("$sessionId", params.sessionId),
				to,
			},
			children,
		),
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useOptionalToast: () => null,
	useToast: () => ({
		dismiss: () => {},
		error: () => "",
		info: () => "",
		loading: () => "",
		show: () => "",
		success: () => "",
		update: () => {},
	}),
}));

const queryKey = () => ["admin", "hygiene"];

mock.module("@/lib/api", () => {
	const procedure = {
		key: queryKey,
		mutationOptions: () => ({ mutationFn: async () => undefined, mutationKey: queryKey() }),
		queryOptions: () => ({ queryFn: async () => undefined, queryKey: queryKey() }),
	};
	return {
		client: {},
		orpc: {
			admin: {
				hygiene: {
					check: procedure,
					key: queryKey,
					runDeterministic: procedure,
					spawn: procedure,
					status: procedure,
					updateSettings: procedure,
				},
				settings: {
					get: procedure,
				},
				workspace: {
					key: queryKey,
				},
			},
		},
	};
});

const message = (key: string, values?: Record<string, string | number>) => {
	const labels: Record<string, string> = {
		hygiene_char_count: `${values?.count ?? 0} / ${values?.max ?? 0} characters`,
		hygiene_check: "Run health check",
		hygiene_current: "Current",
		hygiene_deterministic: "Run deterministic cleanup",
		hygiene_deterministic_nothing: "No rows needed cleanup in this scope.",
		hygiene_deterministic_summary: "Cleanup summary",
		hygiene_dry_run: "Dry run",
		hygiene_dry_run_badge: "Dry run",
		hygiene_force: "Force spawn when healthy",
		hygiene_instructions_label: "Instructions",
		hygiene_instructions_placeholder: "Optional guidance for the maintenance workspace",
		hygiene_last_spawn_notice: "Latest hygiene workspace",
		hygiene_last_spawned: "Last hygiene workspace",
		hygiene_live_run_badge: "Live run",
		hygiene_loading: "Loading data hygiene…",
		hygiene_model_empty: "No model provider is available.",
		hygiene_needs_attention_body: "These hygiene thresholds currently need attention:",
		hygiene_needs_attention_title: "Data needs attention",
		hygiene_never: "Never",
		hygiene_none: "None",
		hygiene_not_checked_title: "Health not checked yet",
		hygiene_not_scheduled: "Not scheduled",
		hygiene_open_session: "Open workspace session",
		hygiene_outdated: "Outdated",
		hygiene_reason_embedding_backlog: "Memory embeddings are pending",
		hygiene_reason_memory_candidates: "Stale memory candidates exceed the threshold",
		hygiene_reason_migration_outdated: "Database migrations are not current",
		hygiene_reason_sticker_candidates: "Sticker candidates exceed the threshold",
		hygiene_runs_title: "Hygiene actions",
		hygiene_scope_all: "All data",
		hygiene_scope_label: "Scope",
		hygiene_scope_memory: "Memory",
		hygiene_scope_runtime: "Runtime",
		hygiene_scope_sticker: "Stickers",
		hygiene_setting_cooldown: "Cooldown (minutes)",
		hygiene_setting_dry_run_default: "Default to dry run",
		hygiene_setting_enabled: "Enable data hygiene",
		hygiene_setting_max_items: "Maximum items per run",
		hygiene_setting_memory_stale: "Memory stale threshold (days)",
		hygiene_setting_model: "Maintenance model override",
		hygiene_setting_model_default: "Use the runtime hygiene model",
		hygiene_setting_model_unavailable: "not in the current catalog",
		hygiene_setting_schedule_enabled: "Run on a schedule",
		hygiene_setting_schedule_interval: "Schedule interval (minutes)",
		hygiene_setting_snapshot: "Snapshot before writes",
		hygiene_setting_sticker_missing: "Sticker missing threshold",
		hygiene_settings_discard: "Discard changes",
		hygiene_settings_invalid: "Fix the out-of-range values before saving.",
		hygiene_settings_save: "Save data hygiene settings",
		hygiene_settings_saved: "Data hygiene settings saved",
		hygiene_settings_title: "Data hygiene settings",
		hygiene_spawn: "Spawn hygiene workspace",
		hygiene_spawn_scope: `Started a hygiene run for ${values?.scope ?? ""}.`,
		hygiene_spawned: "Hygiene workspace started",
		hygiene_spawned_dry_run: "Hygiene dry run started",
		hygiene_stat_consecutive_failures: "Consecutive failures",
		hygiene_stat_cooldown_until: "Cooldown until",
		hygiene_stat_embedding_pending: "Pending embeddings",
		hygiene_stat_last_checked: "Last checked",
		hygiene_stat_last_completed: "Last completed",
		hygiene_stat_memory_candidates: "Memory candidates",
		hygiene_stat_migration_current: "Migration current",
		hygiene_stat_next_run: "Next scheduled run",
		hygiene_stat_sticker_candidates: "Sticker candidates",
		hygiene_stat_zero_progress_streak: "Zero-progress streak",
		hygiene_title: "Data hygiene",
		hygiene_unknown: "Unknown",
		hygiene_validation_range: `Enter an integer between ${values?.min ?? 0} and ${values?.max ?? 0}.`,
	};
	return labels[key] ?? key;
};

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, property) => {
				if (typeof property !== "string") return undefined;
				return (values?: Record<string, string | number>) => message(property, values);
			},
		},
	),
}));

const { DataHygieneCardView } = await import("./data-hygiene-card");

function renderCard(component: ReactNode) {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>{component}</QueryClientProvider>,
	);
}

const healthyState: DataHygieneState = {
	health: {
		checkedAtMs: 1_700_000_000_000,
		healthy: true,
		metrics: {
			embeddingPendingRows: 0,
			memoryCandidateCount: 0,
			migrationCurrent: true,
			migrationVersion: "0042",
			stickerCandidateCount: 0,
		},
		reasons: [],
		thresholds: {
			memoryCandidates: 20,
			migrationCurrent: true,
			stickerCandidates: 50,
		},
	},
	runtime: {
		cooldownUntilMs: null,
		consecutiveFailures: 0,
		lastCheckedAtMs: 1_700_000_000_000,
		lastCompletedAtMs: 1_699_000_000_000,
		lastMigrationVersion: "0042",
		lastSpawnedAtMs: 1_698_000_000_000,
		lastSpawnedSessionId: "session-hygiene-1",
		scheduleNextRunAtMs: 1_701_000_000_000,
		zeroProgressStreak: 0,
	},
	settings: {
		cooldownMinutes: 60,
		dryRunDefault: false,
		enabled: true,
		maxItemsPerRun: 200,
		memoryStaleThreshold: 30,
		model: undefined,
		preRunSnapshotEnabled: true,
		scheduleEnabled: true,
		scheduleIntervalMinutes: 1_440,
		stickerMissingThreshold: 50,
	},
};

const unhealthyState: DataHygieneState = {
	...healthyState,
	health: {
		checkedAtMs: 1_700_000_000_000,
		healthy: false,
		metrics: {
			embeddingPendingRows: 7,
			memoryCandidateCount: 31,
			migrationCurrent: false,
			migrationVersion: "0041",
			stickerCandidateCount: 64,
		},
		reasons: [
			"memory_candidates",
			"sticker_candidates",
			"embedding_backlog",
			"migration_outdated",
		],
		thresholds: {
			memoryCandidates: 20,
			migrationCurrent: false,
			stickerCandidates: 50,
		},
	},
	runtime: {
		...healthyState.runtime,
		consecutiveFailures: 2,
		zeroProgressStreak: 3,
	},
};

describe("DataHygieneCardView", () => {
	test("renders no status for healthy data, all requested stats, and the last spawned session link", () => {
		const html = renderCard(<DataHygieneCardView state={healthyState} />);
		expect(html).not.toContain("Data is healthy");
		expect(html).not.toContain("Data needs attention");
		expect(html).toContain("Memory candidates");
		expect(html).toContain("Pending embeddings");
		expect(html).toContain("Sticker candidates");
		expect(html).toContain("Migration current");
		expect(html).toContain("Consecutive failures");
		expect(html).toContain("Zero-progress streak");
		expect(html).toContain("Last checked");
		expect(html).toContain("Last completed");
		expect(html).toContain("Next scheduled run");
		expect(html).toContain("Cooldown until");
		expect(html).toContain("Current");
		expect(html).toContain('href="/workspace/session-hygiene-1"');
		expect(html).toContain("Open workspace session");
	});

	test("renders needs-attention reasons and failure tones for unhealthy data", () => {
		const html = renderCard(<DataHygieneCardView state={unhealthyState} />);
		expect(html).toContain("Data needs attention");
		expect(html).toContain("Stale memory candidates exceed the threshold");
		expect(html).toContain("Sticker candidates exceed the threshold");
		expect(html).toContain("Memory embeddings are pending");
		expect(html).toContain("Database migrations are not current");
		expect(html).toContain(">31<");
		expect(html).toContain(">7<");
		expect(html).toContain(">64<");
		expect(html).toContain(">2<");
		expect(html).toContain(">3<");
		expect(html).toContain("Outdated");
	});

	test("renders the unchecked state and all action, scope, and settings controls", () => {
		const html = renderCard(
			<DataHygieneCardView state={{ ...healthyState, health: null }} />,
		);
		expect(html).toContain("Health not checked yet");
		expect(html).toContain("Run health check");
		expect(html).toContain("Run deterministic cleanup");
		expect(html).toContain("Spawn hygiene workspace");
		expect(html).toContain("All data");
		expect(html).toContain(">all</textarea>");
		expect(html).toContain("Enable data hygiene");
		expect(html).toContain("Run on a schedule");
		expect(html).toContain("Schedule interval (minutes)");
		expect(html).toContain("Cooldown (minutes)");
		expect(html).toContain("Memory stale threshold (days)");
		expect(html).toContain("Sticker missing threshold");
		expect(html).toContain("Maximum items per run");
		expect(html).toContain("Snapshot before writes");
		expect(html).toContain("Use the runtime hygiene model");
		expect(html).not.toContain("Save data hygiene settings");
		expect(html).toContain('maxLength="4000"');
	});

	test("shows SaveBar with save action when a hygiene setting is modified", async () => {
		// @ts-expect-error jsdom ships no type declarations
		const { JSDOM } = (await import("jsdom")) as unknown as {
			JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
		};
		const { window: win } = new JSDOM("<!doctype html><body></body>", {
			url: "http://127.0.0.1:7420/",
		});
		const prev = new Map<string, PropertyDescriptor | undefined>();
		const setGlobal = (key: string, value: unknown) => {
			if (!prev.has(key)) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		};
		setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		setGlobal("window", win);
		setGlobal("document", win.document);
		for (const key of Object.getOwnPropertyNames(win).filter(
			(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
		)) {
			setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
		}

		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={new QueryClient()}>
						<DataHygieneCardView state={{ ...healthyState, health: null }} />
					</QueryClientProvider>,
				);
			});
			expect(container.querySelector('[data-slot="save-bar"]')).toBeNull();
			expect(container.textContent).not.toContain("Save data hygiene settings");

			const label = Array.from(container.querySelectorAll("label")).find(
				(el) => el.textContent === "Schedule interval (minutes)",
			);
			const inputId = label?.getAttribute("for");
			const input = inputId ? (win.document.getElementById(inputId) as HTMLInputElement | null) : null;
			expect(input).not.toBeNull();

			await act(async () => {
				const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
				setter?.call(input, "720");
				input!.dispatchEvent(new win.Event("input", { bubbles: true }));
				input!.dispatchEvent(new win.Event("change", { bubbles: true }));
			});

			expect(container.querySelector('[data-slot="save-bar"]')).not.toBeNull();
			expect(container.textContent).toContain("Save data hygiene settings");
		} finally {
			await act(async () => root.unmount());
			for (const [key, desc] of prev.entries()) {
				if (desc === undefined) Reflect.deleteProperty(globalThis, key);
				else Object.defineProperty(globalThis, key, desc);
			}
			win.close();
		}
	});

	test("renders the selected model override instead of the runtime default", () => {
		const html = renderCard(
			<DataHygieneCardView
				availableModels={[
					{ capabilities: [], id: "model-a", providerId: "provider-a" },
				]}
				state={{
					...healthyState,
					settings: {
						...healthyState.settings,
						model: { modelId: "model-a", providerId: "provider-a" },
					},
				}}
			/>,
		);
		expect(html).toContain("provider-a");
		expect(html).not.toContain("Use the runtime hygiene model");
	});

	test("initializes the dry-run control from settings.dryRunDefault", () => {
		const html = renderCard(
			<DataHygieneCardView
				state={{
					...healthyState,
					settings: { ...healthyState.settings, dryRunDefault: true },
				}}
			/>,
		);
		const dryRunId = /<label for="([^"]+)"[^>]*>Dry run<\/label>/.exec(html)?.[1];
		expect(dryRunId).toBeDefined();
		expect(html).toMatch(
			new RegExp(`<button id="${dryRunId}"[^>]*aria-checked="true"`),
		);
	});

	test("labels every setting, action, and numeric control", () => {
		const html = renderCard(<DataHygieneCardView state={healthyState} />);
		for (const label of [
			"Scope",
			"Dry run",
			"Force spawn when healthy",
			"Instructions",
			"Enable data hygiene",
			"Run on a schedule",
			"Schedule interval (minutes)",
			"Cooldown (minutes)",
			"Memory stale threshold (days)",
			"Sticker missing threshold",
			"Maximum items per run",
			"Snapshot before writes",
			"Default to dry run",
			"Maintenance model override",
		]) {
			expect(html).toContain(`>${label}</label>`);
		}
	});
});
