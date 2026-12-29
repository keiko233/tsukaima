"use client";

import { useMutation } from "@tanstack/react-query";
import { ArrowDownToLine, Search, Trash2, X } from "lucide-react";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent,
} from "react";
import {
	Button,
	ConfirmDialog,
	IconButton,
	Input,
	Kbd,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { logLevels as LOG_LEVELS, orpc, type LogLevel } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { useLogStream } from "@/lib/use-log-stream";
import { m } from "@/paraglide/messages";
import { LogTerminal } from "@/routes/(system)/_modules/log-terminal";
import { useMediaQuery } from "../hooks/use-media-query";

const HEIGHT_KEY = "tsukaima.webui.log-panel-height";
const MIN_HEIGHT = 200;
const DEFAULT_HEIGHT = 340;

type LogFilter = "all" | LogLevel;

function clampHeight(value: number): number {
	if (typeof window === "undefined") return DEFAULT_HEIGHT;
	return Math.max(MIN_HEIGHT, Math.min(value, window.innerHeight * 0.8));
}

function storedHeight(): number {
	if (typeof window === "undefined") return DEFAULT_HEIGHT;
	try {
		const value = Number(window.localStorage.getItem(HEIGHT_KEY));
		if (!Number.isFinite(value) || value <= 0) return DEFAULT_HEIGHT;
		return clampHeight(value);
	} catch {
		return DEFAULT_HEIGHT;
	}
}

function persistHeight(height: number): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(HEIGHT_KEY, String(height));
	} catch {
		// Ignore quota or private-mode errors.
	}
}

/**
 * Non-modal bottom log dock (P-SH-15, P-SH-16).
 * Starts from the rail edge on desktop/medium and opens full screen on compact.
 */
export function LogDock({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
	const toast = useToast();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const { capacity, clearLocal, entries, streamState } = useLogStream(open);
	const [search, setSearch] = useState("");
	const [filterLevel, setFilterLevel] = useState<LogFilter>("all");
	const [follow, setFollow] = useState(true);
	const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
	const [height, setHeight] = useState(storedHeight);
	const heightRef = useRef(height);
	const resizeRef = useRef<{ pointerId: number; startY: number; startHeight: number } | null>(
		null,
	);

	const clearLogs = useMutation(
		orpc.admin.diagnostics.clearLogs.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_logs_clear_failed(), { description: errorMessage(error) }),
			onSuccess: ({ cleared }) => {
				clearLocal();
				toast.success(m.toast_logs_cleared(), {
					description: m.toast_logs_cleared_description({ count: cleared }),
				});
			},
		}),
	);

	useEffect(() => {
		if (!open) return;
		const onResize = () => setHeight((current) => clampHeight(current));
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [open]);

	const filtered = useMemo(() => {
		const query = search.trim().toLowerCase();
		return entries.filter(
			(entry) =>
				(filterLevel === "all" || entry.level === filterLevel) &&
				(query.length === 0 || entry.text.toLowerCase().includes(query)),
		);
	}, [entries, filterLevel, search]);

	const resize = (next: number) => {
		const bounded = clampHeight(next);
		heightRef.current = bounded;
		setHeight(bounded);
		return bounded;
	};

	const startResize = (event: PointerEvent<HTMLDivElement>) => {
		resizeRef.current = {
			pointerId: event.pointerId,
			startHeight: heightRef.current,
			startY: event.clientY,
		};
		event.currentTarget.setPointerCapture(event.pointerId);
	};

	const moveResize = (event: PointerEvent<HTMLDivElement>) => {
		const active = resizeRef.current;
		if (active === null || active.pointerId !== event.pointerId) return;
		resize(active.startHeight + (active.startY - event.clientY));
	};

	const endResize = () => {
		if (resizeRef.current === null) return;
		resizeRef.current = null;
		persistHeight(heightRef.current);
	};

	const resizeByKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const next = resize(heightRef.current + (event.key === "ArrowUp" ? 24 : -24));
		persistHeight(next);
	};

	const handleSectionKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (event.key === "Escape" && !clearConfirmOpen) {
			event.stopPropagation();
			onClose();
		}
	};

	if (!open) return null;

	const streamLabel =
		streamState === "live"
			? null
			: streamState === "reconnecting"
				? m.shell_logs_reconnecting()
				: m.shell_logs_connecting();

	return (
		<>
			<section
				aria-label={m.shell_logs_title()}
				onKeyDown={handleSectionKeyDown}
				className={cn(
					"fixed right-0 bottom-0 left-0 z-40 flex flex-col overflow-hidden border-t border-border bg-sidebar shadow-floating",
					"md:left-16",
					"max-md:inset-0 max-md:h-dvh max-md:border-t-0",
				)}
				style={compact ? undefined : { height }}
			>
				<div
					role="separator"
					aria-label={m.shell_logs_resize()}
					aria-orientation="horizontal"
					aria-valuenow={height}
					tabIndex={0}
					onPointerDown={startResize}
					onPointerMove={moveResize}
					onPointerUp={endResize}
					onPointerCancel={endResize}
					onKeyDown={resizeByKeyboard}
					className="absolute inset-x-0 top-0 z-10 hidden h-1.5 cursor-row-resize touch-none outline-none hover:bg-line2 focus-visible:bg-line2 md:block"
				/>
				{compact ? (
					<header className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-2">
						<div className="flex min-h-11 items-center gap-2">
							<h2 className="min-w-0 truncate text-base font-semibold text-ink">
								{m.shell_logs_title()}
							</h2>
							{streamLabel !== null ? (
								<span className="shrink-0 text-xs text-warning">{streamLabel}</span>
							) : null}
							<IconButton
								size="lg"
								className="ml-auto size-11"
								label={m.shell_logs_close()}
								onClick={onClose}
								icon={<X />}
							/>
						</div>
						<div className="flex items-center gap-1.5 touch:gap-2">
							<Input
								size="sm"
								className="min-w-0 flex-1"
								aria-label={m.shell_logs_search()}
								leadingIcon={<Search />}
								placeholder={m.shell_logs_search()}
								value={search}
								onValueChange={setSearch}
							/>
							<Select
								value={filterLevel}
								onValueChange={(value) => setFilterLevel(value as LogFilter)}
							>
								<SelectTrigger
									size="sm"
									aria-label={m.shell_logs_all_levels()}
									className="w-28 shrink-0"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">{m.shell_logs_all_levels()}</SelectItem>
									{LOG_LEVELS.map((level) => (
										<SelectItem key={level} value={level}>
											{level}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								size="sm"
								variant={follow ? "accent" : "ghost"}
								aria-pressed={follow}
								aria-label={m.shell_logs_follow()}
								leadingIcon={<ArrowDownToLine />}
								onClick={() => setFollow((value) => !value)}
							/>
							<IconButton
								size="sm"
								label={m.shell_logs_clear()}
								disabled={disconnected || clearLogs.isPending || entries.length === 0}
								onClick={() => setClearConfirmOpen(true)}
								icon={<Trash2 />}
							/>
						</div>
					</header>
				) : (
					<header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
						<div className="flex min-w-0 items-center gap-2">
							<h2 className="text-base font-semibold text-ink">{m.shell_logs_title()}</h2>
							<Kbd keys="Ctrl `" />
						</div>
						{streamLabel !== null ? (
							<span className="shrink-0 text-xs text-warning">{streamLabel}</span>
						) : null}
						<div className="ml-auto flex shrink-0 items-center gap-1.5 touch:gap-2">
							<Input
								size="sm"
								className="w-52 shrink-0"
								aria-label={m.shell_logs_search()}
								leadingIcon={<Search />}
								placeholder={m.shell_logs_search()}
								value={search}
								onValueChange={setSearch}
							/>
							<Select
								value={filterLevel}
								onValueChange={(value) => setFilterLevel(value as LogFilter)}
							>
								<SelectTrigger
									size="sm"
									aria-label={m.shell_logs_all_levels()}
									className="w-28 shrink-0"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">{m.shell_logs_all_levels()}</SelectItem>
									{LOG_LEVELS.map((level) => (
										<SelectItem key={level} value={level}>
											{level}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								size="sm"
								variant={follow ? "accent" : "ghost"}
								aria-pressed={follow}
								leadingIcon={<ArrowDownToLine />}
								onClick={() => setFollow((value) => !value)}
							>
								{m.shell_logs_follow()}
							</Button>
							<IconButton
								size="sm"
								label={m.shell_logs_clear()}
								disabled={disconnected || clearLogs.isPending || entries.length === 0}
								onClick={() => setClearConfirmOpen(true)}
								icon={<Trash2 />}
							/>
							<IconButton
								size="sm"
								label={m.shell_logs_close()}
								onClick={onClose}
								icon={<X />}
							/>
						</div>
					</header>
				)}
				<div className="flex min-h-0 flex-1 flex-col bg-sidebar">
					<LogTerminal
						className="max-h-none min-h-0 flex-1 rounded-none border-0"
						emptyLabel={m.shell_logs_empty()}
						entries={filtered}
						follow={follow}
					/>
				</div>
				<footer className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-border px-4 text-xs text-muted-foreground tabular-nums">
					<span>
						{m.shell_logs_footer({
							capacity,
							count: entries.length,
							matched: filtered.length,
						})}
					</span>
				</footer>
			</section>

			<ConfirmDialog
				open={clearConfirmOpen}
				onOpenChange={setClearConfirmOpen}
				title={m.shell_logs_clear_title()}
				description={m.shell_logs_clear_body({ count: entries.length })}
				confirmLabel={m.shell_logs_clear_confirm()}
				confirmIcon={<Trash2 />}
				onConfirm={async () => {
					await clearLogs.mutateAsync();
				}}
			/>
		</>
	);
}
