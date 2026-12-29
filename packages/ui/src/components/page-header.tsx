"use client";

import { ArrowLeft, Ellipsis } from "lucide-react";
import { Fragment, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { useCompactViewport } from "../lib/hooks/use-compact.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import { IconButton } from "./icon-button.tsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "./menu.tsx";

export const pageHeaderMessages = {
	moreActions: "More actions",
};

export type PageHeaderMessages = typeof pageHeaderMessages;

export interface PageHeaderBack {
	label: string;
	onBack: () => void;
}

export interface PageHeaderAction {
	id: string;
	label: string;
	description?: string;
	icon: ReactNode;
	onSelect?: () => void;
	render?: ReactElement;
	primary?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	loading?: boolean;
	pressed?: boolean;
	badge?: number;
	overflow?: boolean;
}

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
	title: ReactNode;
	meta?: readonly ReactNode[];
	actions?: readonly PageHeaderAction[];
	extra?: ReactNode;
	/** Keep `extra` inline with actions on compact viewports when it fits (C-PH-02). */
	extraInline?: boolean;
	back?: PageHeaderBack;
	headingLevel?: 1 | 2;
	/** Top-level compact list headers render at text-xl with no back button (C-PH-02). */
	list?: boolean;
	labels?: Partial<PageHeaderMessages>;
}

const MAX_DESKTOP_SECONDARY = 3;
const MAX_COMPACT_VISIBLE = 2;

function formatBadge(count: number): string {
	return count > 99 ? "99+" : String(count);
}

export function partitionHeaderActions(
	actions: readonly PageHeaderAction[] | undefined,
	compact: boolean,
): {
	primary: PageHeaderAction | undefined;
	visibleSecondary: PageHeaderAction[];
	toggles: PageHeaderAction[];
	compactVisible: PageHeaderAction[];
	overflow: PageHeaderAction[];
} {
	if (!actions || actions.length === 0) {
		return {
			primary: undefined,
			visibleSecondary: [],
			toggles: [],
			compactVisible: [],
			overflow: [],
		};
	}

	const forcedOverflow = new Set(actions.filter((a) => a.overflow === true).map((a) => a.id));
	const candidates = actions.filter((a) => !forcedOverflow.has(a.id));

	if (compact) {
		// Compact (C-PH-02): at most 2 visible icon-only actions chosen as:
		// primary, then non-overflow destructive (a stop must not hide), then array order.
		const picked: PageHeaderAction[] = [];
		const addIfRoom = (action: PageHeaderAction | undefined) => {
			if (!action || picked.includes(action) || picked.length >= MAX_COMPACT_VISIBLE) return;
			picked.push(action);
		};
		const primary = candidates.find((a) => a.primary === true);
		addIfRoom(primary);
		for (const action of candidates) {
			if (action.destructive) addIfRoom(action);
		}
		for (const action of candidates) {
			addIfRoom(action);
		}
		const pickedSet = new Set(picked);
		const overflow = actions.filter((a) => !pickedSet.has(a));
		return {
			primary,
			visibleSecondary: [],
			toggles: [],
			compactVisible: picked,
			overflow,
		};
	}

	const primary = candidates.find((a) => a.primary === true);
	const toggles = candidates.filter((a) => a !== primary && a.pressed !== undefined);
	const secondary = candidates.filter((a) => a !== primary && a.pressed === undefined);
	const visibleSecondary = secondary.slice(0, MAX_DESKTOP_SECONDARY);
	const overflowSecondary = secondary.slice(MAX_DESKTOP_SECONDARY);
	const overflowSet = new Set([
		...actions.filter((a) => a.overflow === true),
		...overflowSecondary,
	]);
	const overflow = actions.filter((a) => overflowSet.has(a));

	return {
		primary,
		visibleSecondary,
		toggles,
		compactVisible: [],
		overflow,
	};
}

function renderInlineBadge(badge: number | undefined) {
	if (badge === undefined || badge <= 0) return null;
	return (
		<span
			aria-hidden="true"
			className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 text-xs font-semibold text-background tabular-nums"
		>
			{formatBadge(badge)}
		</span>
	);
}

function renderIconAction(action: PageHeaderAction) {
	return (
		<div key={action.id} className="relative inline-flex shrink-0">
			<IconButton
				label={action.label}
				icon={action.icon}
				loading={action.loading}
				disabled={action.disabled}
				pressed={action.pressed}
				destructive={action.destructive === true}
				onClick={action.onSelect}
				render={action.render}
			/>
			{action.badge !== undefined && action.badge > 0 ? (
				<span
					aria-hidden="true"
					className="pointer-events-none absolute -top-0.5 -end-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 text-xs font-semibold text-background tabular-nums"
				>
					{formatBadge(action.badge)}
				</span>
			) : null}
		</div>
	);
}

function renderOverflowMenu(overflow: readonly PageHeaderAction[], moreLabel: string) {
	const regular = overflow.filter((action) => !action.destructive);
	const destructive = overflow.filter((action) => action.destructive);
	return (
		<Menu>
			<MenuTrigger
				render={<IconButton label={moreLabel} icon={<Ellipsis aria-hidden="true" />} />}
			/>
			<MenuContent align="end" title={moreLabel}>
				{regular.map((action) => (
					<MenuItem
						key={action.id}
						icon={action.icon}
						{...(action.description === undefined ? {} : { description: action.description })}
						{...(action.disabled === undefined ? {} : { disabled: action.disabled })}
						{...(action.onSelect === undefined ? {} : { onSelect: action.onSelect })}
						{...(action.render === undefined ? {} : { render: action.render })}
					>
						{action.label}
					</MenuItem>
				))}
				{regular.length > 0 && destructive.length > 0 ? <MenuSeparator /> : null}
				{destructive.map((action) => (
					<MenuItem
						key={action.id}
						icon={action.icon}
						destructive
						{...(action.disabled === undefined ? {} : { disabled: action.disabled })}
						{...(action.onSelect === undefined ? {} : { onSelect: action.onSelect })}
						{...(action.render === undefined ? {} : { render: action.render })}
					>
						{action.label}
					</MenuItem>
				))}
			</MenuContent>
		</Menu>
	);
}

export function PageHeader({
	title,
	meta,
	actions,
	extra,
	extraInline = false,
	back,
	headingLevel = 1,
	list = false,
	labels,
	className,
	...rest
}: PageHeaderProps) {
	const compact = useCompactViewport();
	const t = useMessages("pageHeader", pageHeaderMessages, labels);
	const Heading = headingLevel === 1 ? "h1" : "h2";
	const metaItems = meta?.filter((item) => item !== null && item !== undefined && item !== false);
	const { primary, visibleSecondary, toggles, compactVisible, overflow } = partitionHeaderActions(
		actions,
		compact,
	);
	const keepExtraInline = !compact || extraInline;
	const hasControls =
		(keepExtraInline && extra != null) ||
		primary !== undefined ||
		visibleSecondary.length > 0 ||
		toggles.length > 0 ||
		compactVisible.length > 0 ||
		overflow.length > 0;

	return (
		<header
			{...rest}
			className={cn(
				"flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-4 border-b border-border px-6 py-2",
				"max-md:min-h-13 max-md:gap-2 max-md:px-1 max-md:py-1.5",
				className,
			)}
		>
			<div className={cn("flex min-w-0 flex-1 items-center gap-2", list && "max-md:ps-3")}>
				{back && !list ? (
					<IconButton
						label={back.label}
						onClick={back.onBack}
						icon={<ArrowLeft aria-hidden="true" />}
						className="shrink-0"
					/>
				) : null}
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<Heading
						className={cn(
							"truncate font-semibold text-ink",
							list ? "text-lg max-md:text-xl" : "min-w-[8ch] text-lg",
						)}
					>
						{title}
					</Heading>
					{metaItems && metaItems.length > 0 ? (
						<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
							{metaItems.map((item, index) => (
								<Fragment key={index}>
									{index > 0 ? (
										<span aria-hidden="true" className="select-none text-muted-foreground">
											·
										</span>
									) : null}
									<span className="inline-flex min-w-0 items-center gap-1">{item}</span>
								</Fragment>
							))}
						</div>
					) : null}
				</div>
			</div>
			{hasControls ? (
				<div className="flex shrink-0 items-center gap-2">
					{keepExtraInline && extra != null ? (
						<div className="flex shrink-0 items-center gap-2">{extra}</div>
					) : null}
					{compact ? (
						compactVisible.map(renderIconAction)
					) : (
						<>
							{visibleSecondary.map((action) => (
								<Button
									key={action.id}
									size="sm"
									variant={action.destructive ? "danger" : "secondary"}
									leadingIcon={action.icon}
									loading={action.loading}
									disabled={action.disabled}
									onClick={action.onSelect}
									render={action.render}
								>
									<span>{action.label}</span>
									{renderInlineBadge(action.badge)}
								</Button>
							))}
							{primary !== undefined ? (
								primary.pressed !== undefined ? (
									renderIconAction(primary)
								) : (
									<Button
										size="sm"
										variant="primary"
										leadingIcon={primary.icon}
										loading={primary.loading}
										disabled={primary.disabled}
										onClick={primary.onSelect}
										render={primary.render}
									>
										<span>{primary.label}</span>
										{renderInlineBadge(primary.badge)}
									</Button>
								)
							) : null}
							{toggles.map(renderIconAction)}
						</>
					)}
					{overflow.length > 0 ? renderOverflowMenu(overflow, t("moreActions")) : null}
				</div>
			) : null}
			{!keepExtraInline && extra != null ? (
				<div className="flex w-full min-w-0 items-center gap-2 px-3 pb-1">{extra}</div>
			) : null}
		</header>
	);
}
