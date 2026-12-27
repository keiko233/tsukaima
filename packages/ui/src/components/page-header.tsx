"use client";

import { ArrowLeft, Ellipsis } from "lucide-react";
import { Fragment, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { useCompactViewport } from "../lib/hooks/use-compact.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import { IconButton } from "./icon-button.tsx";
import {
	Menu,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
} from "./menu.tsx";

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
	icon: ReactNode;
	onSelect?: () => void;
	render?: ReactElement;
	primary?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	loading?: boolean;
	pressed?: boolean;
	badge?: number;
}

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
	title: ReactNode;
	meta?: readonly ReactNode[];
	actions?: readonly PageHeaderAction[];
	extra?: ReactNode;
	back?: PageHeaderBack;
	headingLevel?: 1 | 2;
	/** Top-level compact list headers render at text-xl with no back button (C-PH-02). */
	list?: boolean;
	labels?: Partial<PageHeaderMessages>;
}

const MAX_DESKTOP_SECONDARY = 3;

function formatBadge(count: number): string {
	return count > 99 ? "99+" : String(count);
}

export function partitionHeaderActions(
	actions: readonly PageHeaderAction[] | undefined,
	compact: boolean,
): {
	primary: PageHeaderAction | undefined;
	visibleSecondary: PageHeaderAction[];
	overflow: PageHeaderAction[];
} {
	if (!actions || actions.length === 0) {
		return { primary: undefined, visibleSecondary: [], overflow: [] };
	}
	const primary = actions.find((action) => action.primary === true);
	const secondary = actions.filter((action) => action !== primary);

	if (compact) {
		// Compact headers keep only the primary action icon-only beside overflow so the title
		// always keeps at least 8 characters.
		return {
			primary,
			visibleSecondary: [],
			overflow: secondary,
		};
	}

	return {
		primary,
		visibleSecondary: secondary.slice(0, MAX_DESKTOP_SECONDARY),
		overflow: secondary.slice(MAX_DESKTOP_SECONDARY),
	};
}

function renderActionBadge(badge: number | undefined) {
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

function renderOverflowMenu(
	overflow: readonly PageHeaderAction[],
	moreLabel: string,
) {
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
	const { primary, visibleSecondary, overflow } = partitionHeaderActions(actions, compact);
	const hasControls = extra != null || primary !== undefined || visibleSecondary.length > 0 || overflow.length > 0;

	return (
		<header
			{...rest}
			className={cn(
				"flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-4 border-b border-border px-6 py-2",
				"max-md:min-h-15 max-md:gap-2 max-md:px-1",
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
				<div className="flex shrink-0 items-center gap-2 max-md:gap-1">
					{!compact && extra != null ? (
						<div className="flex shrink-0 items-center gap-2">{extra}</div>
					) : null}
					{visibleSecondary.map((action) => (
						<Button
							key={action.id}
							size="sm"
							variant={action.destructive ? "danger" : "secondary"}
							leadingIcon={action.icon}
							loading={action.loading}
							disabled={action.disabled}
							aria-pressed={action.pressed}
							onClick={action.onSelect}
							render={action.render}
						>
							<span>{action.label}</span>
							{renderActionBadge(action.badge)}
						</Button>
					))}
					{primary !== undefined ? (
						compact ? (
							<div className="relative inline-flex shrink-0">
								<IconButton
									label={primary.label}
									icon={primary.icon}
									loading={primary.loading}
									disabled={primary.disabled}
									pressed={primary.pressed}
									onClick={primary.onSelect}
									render={primary.render}
								/>
								{primary.badge !== undefined && primary.badge > 0 ? (
									<span
										aria-hidden="true"
										className="pointer-events-none absolute -top-0.5 -end-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 text-xs font-semibold text-background tabular-nums"
									>
										{formatBadge(primary.badge)}
									</span>
								) : null}
							</div>
						) : (
							<Button
								size="sm"
								variant="primary"
								leadingIcon={primary.icon}
								loading={primary.loading}
								disabled={primary.disabled}
								aria-pressed={primary.pressed}
								onClick={primary.onSelect}
								render={primary.render}
							>
								<span>{primary.label}</span>
								{renderActionBadge(primary.badge)}
							</Button>
						)
					) : null}
					{overflow.length > 0 ? renderOverflowMenu(overflow, t("moreActions")) : null}
				</div>
			) : null}
			{compact && extra != null ? (
				<div className="flex w-full min-w-0 items-center gap-2 px-3 pb-1">{extra}</div>
			) : null}
		</header>
	);
}
