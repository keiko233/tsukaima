"use client";

import { useNavigate, useSearch } from "@tanstack/react-router";
import {
	Drawer,
	EmptyState,
	IconButton,
	Input,
	ListRow,
	LocaleProvider,
	SectionLabel,
	SegmentedControl,
	SidebarHeader,
	Tag,
	TextLink,
	ToastProvider,
	UnsavedChangesProvider,
	cn,
} from "@tsukaima/ui";
import { Check, Link2, Menu, Search, SearchX } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyThemePreference, resolveTheme } from "@/lib/theme";
import { buildUiMessages } from "@/lib/ui-messages";
import { getLocale, type Locale } from "@/paraglide/runtime";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useGalleryText } from "./gallery-i18n";
import { GALLERY_REGISTRY } from "./gallery-registry";
import {
	GALLERY_CATEGORIES,
	type GalleryEntry,
	type GallerySearchParams,
	type GalleryTheme,
	type GalleryWidth,
} from "./gallery-types";

function matchesQuery(entry: GalleryEntry, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	if (entry.name.toLowerCase().includes(needle)) return true;
	if (entry.id.toLowerCase().includes(needle)) return true;
	if (entry.exports.some((sym) => sym.toLowerCase().includes(needle))) return true;
	if (entry.rules.some((rule) => rule.toLowerCase().includes(needle))) return true;
	if (entry.keywords?.some((kw) => kw.toLowerCase().includes(needle))) return true;
	return false;
}

function GalleryIndexList({
	entries,
	activeId,
	query,
	onQueryChange,
	onSelect,
	locale,
}: {
	readonly entries: readonly GalleryEntry[];
	readonly activeId: string;
	readonly query: string;
	readonly onQueryChange: (value: string) => void;
	readonly onSelect: (entry: GalleryEntry) => void;
	readonly locale: Locale;
}) {
	const { m, t } = useGalleryText(locale);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader title={t(m.gallery_title)}>
				<Input
					type="search"
					size="sm"
					leadingIcon={<Search />}
					value={query}
					onValueChange={onQueryChange}
					placeholder={t(m.gallery_search_placeholder)}
					aria-label={t(m.gallery_search_label)}
				/>
			</SidebarHeader>
			<nav
				aria-label={t(m.gallery_index_title)}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-6"
			>
				{GALLERY_CATEGORIES.map((category) => {
					const items = entries.filter((entry) => entry.category === category.id);
					if (items.length === 0) return null;
					return (
						<div key={category.id} className="mb-2">
							<SectionLabel count={items.length}>{t(m[category.labelKey])}</SectionLabel>
							<ul className="flex flex-col gap-0.5">
								{items.map((entry) => (
									<ListRow
										key={entry.id}
										variant="nav"
										selected={activeId === entry.id}
										title={entry.name}
										render={
											<a
												href={`#${entry.id}`}
												aria-current={activeId === entry.id ? "location" : undefined}
												onClick={(event) => {
													event.preventDefault();
													onSelect(entry);
												}}
											/>
										}
									/>
								))}
							</ul>
						</div>
					);
				})}
			</nav>
		</div>
	);
}

export function ComponentGalleryPage() {
	const search = useSearch({ from: "/dev/components" }) as GallerySearchParams;
	const navigate = useNavigate({ from: "/dev/components" });
	const compact = useMediaQuery("(max-width: 767px)");
	const [query, setQuery] = useState("");
	const [activeId, setActiveId] = useState(() => {
		if (typeof window === "undefined") return GALLERY_REGISTRY[0]?.id ?? "tokens";
		return window.location.hash.replace(/^#/u, "") || GALLERY_REGISTRY[0]?.id || "tokens";
	});
	const [indexOpen, setIndexOpen] = useState(false);
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const lockActiveUntilRef = useRef(0);

	const theme: GalleryTheme = search.theme ?? resolveTheme();
	const width: GalleryWidth = search.width ?? "desktop";
	const locale: Locale = search.lang ?? getLocale();
	const openKey = search.open;

	const { m, t } = useGalleryText(locale);
	const uiMessages = useMemo(() => buildUiMessages(locale), [locale]);

	useEffect(() => {
		if (search.theme === "light" || search.theme === "dark") {
			applyThemePreference(search.theme);
		}
	}, [search.theme]);

	const updateSearch = useCallback(
		(patch: Partial<GallerySearchParams>) => {
			void navigate({
				search: (prev: GallerySearchParams) => {
					const next: GallerySearchParams = { ...prev, ...patch };
					if (patch.open === undefined && "open" in patch) {
						delete next.open;
					}
					return next;
				},
				hash: window.location.hash.replace(/^#/u, "") || undefined,
				replace: true,
			});
		},
		[navigate],
	);

	const setTheme = useCallback(
		(next: GalleryTheme) => {
			applyThemePreference(next);
			updateSearch({ theme: next });
		},
		[updateSearch],
	);

	const setWidth = useCallback(
		(next: GalleryWidth) => {
			updateSearch({ width: next });
		},
		[updateSearch],
	);

	const setLang = useCallback(
		(next: Locale) => {
			updateSearch({ lang: next });
		},
		[updateSearch],
	);

	const setOpenKey = useCallback(
		(next: string | undefined) => {
			updateSearch({ open: next });
		},
		[updateSearch],
	);

	const filteredEntries = useMemo(
		() => GALLERY_REGISTRY.filter((entry) => matchesQuery(entry, query)),
		[query],
	);

	useEffect(() => {
		const syncFromHash = () => {
			const hash = window.location.hash.replace(/^#/u, "");
			if (!hash) return;
			const target = document.getElementById(hash);
			if (target) {
				setActiveId(hash);
				lockActiveUntilRef.current = Date.now() + 250;
				target.scrollIntoView({ block: "start" });
			}
		};
		syncFromHash();
		window.addEventListener("hashchange", syncFromHash);
		return () => window.removeEventListener("hashchange", syncFromHash);
	}, []);

	useEffect(() => {
		const container = scrollContainerRef.current;
		if (!container || filteredEntries.length === 0) return;

		const pickActive = () => {
			if (Date.now() < lockActiveUntilRef.current) return;
			const containerRect = container.getBoundingClientRect();
			const threshold = containerRect.top + 80;
			let current = filteredEntries[0]?.id ?? "";

			if (container.scrollTop + container.clientHeight >= container.scrollHeight - 4) {
				current = filteredEntries[filteredEntries.length - 1]?.id ?? current;
			} else {
				for (const entry of filteredEntries) {
					const el = document.getElementById(entry.id);
					if (!el) continue;
					if (el.getBoundingClientRect().top <= threshold) {
						current = entry.id;
					} else {
						break;
					}
				}
			}

			if (current) setActiveId((prev) => (prev === current ? prev : current));
		};

		const observer = new IntersectionObserver(
			() => pickActive(),
			{
				root: container,
				rootMargin: "0px 0px -65% 0px",
				threshold: [0, 0.1, 1],
			},
		);

		for (const entry of filteredEntries) {
			const el = document.getElementById(entry.id);
			if (el) observer.observe(el);
		}

		container.addEventListener("scroll", pickActive, { passive: true });
		return () => {
			observer.disconnect();
			container.removeEventListener("scroll", pickActive);
		};
	}, [filteredEntries]);

	const handleSelectEntry = (entry: GalleryEntry) => {
		setActiveId(entry.id);
		lockActiveUntilRef.current = Date.now() + 250;
		setIndexOpen(false);
		window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${entry.id}`);
		document.getElementById(entry.id)?.scrollIntoView({ block: "start" });
	};

	const copyAnchor = (id: string) => {
		const url = `${window.location.origin}${window.location.pathname}${window.location.search}#${id}`;
		void navigator.clipboard?.writeText(url);
		setCopiedId(id);
		window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
	};

	return (
		<LocaleProvider locale={locale} messages={uiMessages}>
			<ToastProvider labels={uiMessages.toast as Partial<Record<string, string>>}>
				<UnsavedChangesProvider
					labels={uiMessages.unsavedChanges as Partial<Record<string, string>>}
				>
				<div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-background text-ink">
					{compact ? null : (
						<aside className="flex min-h-0 w-column shrink-0 flex-col border-r border-border bg-sidebar">
							<GalleryIndexList
								entries={filteredEntries}
								activeId={activeId}
								query={query}
								onQueryChange={setQuery}
								onSelect={handleSelectEntry}
								locale={locale}
							/>
						</aside>
					)}

					<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
						<header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-2 md:px-6">
							<div className="flex min-w-0 items-center gap-2">
								{compact ? (
									<IconButton
										label={t(m.gallery_open_index)}
										icon={<Menu />}
										onClick={() => setIndexOpen(true)}
									/>
								) : null}
								<h1 className="truncate text-lg font-semibold text-ink">{t(m.gallery_title)}</h1>
								<Tag>{t(m.gallery_demo_badge)}</Tag>
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<SegmentedControl
									size="sm"
									aria-label={t(m.gallery_theme_label)}
									value={theme}
									onValueChange={(val) => setTheme(val as GalleryTheme)}
									options={[
										{ value: "light", label: t(m.gallery_theme_light) },
										{ value: "dark", label: t(m.gallery_theme_dark) },
									]}
								/>
								{compact ? null : (
									<SegmentedControl
										size="sm"
										aria-label={t(m.gallery_width_label)}
										value={width}
										onValueChange={(val) => setWidth(val as GalleryWidth)}
										options={[
											{ value: "desktop", label: t(m.gallery_width_desktop) },
											{ value: "390", label: t(m.gallery_width_compact) },
										]}
									/>
								)}
								<SegmentedControl
									size="sm"
									aria-label={t(m.gallery_lang_label)}
									value={locale}
									onValueChange={(val) => setLang(val as Locale)}
									options={[
										{ value: "en", label: t(m.gallery_lang_en) },
										{ value: "zh-cn", label: t(m.gallery_lang_zh) },
									]}
								/>
							</div>
						</header>

						<div
							ref={scrollContainerRef}
							className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-5 md:px-6"
						>
							<div
								className={cn(
									"mx-auto flex min-w-0 flex-col gap-10 pb-16",
									width === "390" && !compact
										? "max-w-[390px] rounded-xl border border-border bg-background p-3"
										: "max-w-wide",
								)}
							>
								<p className="text-sm text-muted-foreground">{t(m.gallery_subtitle)}</p>

								{filteredEntries.length === 0 ? (
									<EmptyState
										icon={<SearchX />}
										title={t(m.gallery_no_matches)}
										action={
											<TextLink onClick={() => setQuery("")}>
												{t(m.gallery_clear_search)}
											</TextLink>
										}
									/>
								) : (
									filteredEntries.map((entry) => {
										const Section = entry.render;
										const copied = copiedId === entry.id;
										return (
											<section
												key={entry.id}
												id={entry.id}
												data-gallery={entry.name}
												className="flex min-w-0 scroll-mt-4 flex-col gap-3 border-b border-border pb-8 last:border-b-0"
											>
												<div className="flex flex-wrap items-center justify-between gap-2">
													<div className="flex min-w-0 flex-wrap items-center gap-2">
														<h2 className="text-lg font-semibold text-ink">{entry.name}</h2>
														{entry.rules.map((rule) => (
															<Tag key={rule} mono>
																{rule}
															</Tag>
														))}
													</div>
													<IconButton
														size="sm"
														label={
															copied ? t(m.gallery_anchor_copied) : t(m.gallery_copy_anchor)
														}
														icon={copied ? <Check /> : <Link2 />}
														onClick={() => copyAnchor(entry.id)}
													/>
												</div>
												<div className="min-w-0">
													<Section
														locale={locale}
														width={width}
														openKey={openKey}
														onOpenKeyChange={setOpenKey}
														onThemeChange={setTheme}
													/>
												</div>
											</section>
										);
									})
								)}
							</div>
						</div>
					</div>

					<Drawer
						open={compact && indexOpen}
						onOpenChange={setIndexOpen}
						side="left"
						title={t(m.gallery_index_title)}
					>
						<GalleryIndexList
							entries={filteredEntries}
							activeId={activeId}
							query={query}
							onQueryChange={setQuery}
							onSelect={handleSelectEntry}
							locale={locale}
						/>
					</Drawer>
				</div>
				</UnsavedChangesProvider>
			</ToastProvider>
		</LocaleProvider>
	);
}
