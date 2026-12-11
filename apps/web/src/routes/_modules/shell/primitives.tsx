import { Bot, FolderOpen, MessageCircle, Search, Users, type LucideIcon } from "lucide-react";
import { Input } from "@tsukaima/ui/components/motion/input";
import { cn } from "@tsukaima/ui/lib/utils";

export function Avatar({
	className,
	kind = "human",
	name,
}: {
	className?: string;
	kind?: "assistant" | "bot" | "group" | "human" | "webui";
	name: string;
}) {
	const initial = name.trim().slice(0, 1).toUpperCase() || "?";
	const Icon =
		kind === "assistant" || kind === "bot"
			? Bot
			: kind === "group"
				? Users
				: kind === "webui"
					? FolderOpen
					: null;
	return (
		<span
			aria-hidden="true"
			className={cn(
				"grid size-8 shrink-0 place-items-center rounded-lg bg-line2 text-[13px] font-medium text-ink-soft",
				className,
			)}
		>
			{Icon ? <Icon className="size-4" /> : initial}
		</span>
	);
}

export function IconTile({ className, icon: Icon }: { className?: string; icon: LucideIcon }) {
	return (
		<span
			className={cn(
				"grid size-8 shrink-0 place-items-center rounded-lg bg-line2 text-ink-soft",
				className,
			)}
		>
			<Icon className="size-4" />
		</span>
	);
}

export function SidebarEmpty({
	action,
	description,
	icon: Icon = MessageCircle,
	title,
}: {
	action?: React.ReactNode;
	description?: string;
	icon?: LucideIcon;
	title: string;
}) {
	return (
		<div className="mx-1.5 my-3 rounded-xl border border-dashed border-border px-3 py-5 text-center">
			<div className="mx-auto grid size-8 place-items-center rounded-lg bg-line2 text-ink-soft">
				<Icon className="size-3.5" />
			</div>
			<p className="mt-2.5 text-[13px] font-medium text-ink">{title}</p>
			{description === undefined ? null : (
				<p className="mt-1 text-xs leading-4 text-muted-foreground">{description}</p>
			)}
			{action ? <div className="mt-3 flex justify-center">{action}</div> : null}
		</div>
	);
}

export function InlineError({
	message,
	onRetry,
	retryLabel,
}: {
	message: string;
	onRetry?: () => void;
	retryLabel: string;
}) {
	return (
		<div
			role="alert"
			className="mx-1.5 my-2.5 rounded-md border border-destructive/25 bg-destructive/5 p-2.5"
		>
			<p className="text-xs leading-5 text-destructive">{message}</p>
			{onRetry ? (
				<button
					type="button"
					onClick={onRetry}
					className="mt-1 text-xs font-medium text-destructive underline underline-offset-4"
				>
					{retryLabel}
				</button>
			) : null}
		</div>
	);
}

export function SidebarSearch({
	label,
	onChange,
	value,
}: {
	label: string;
	onChange: (value: string) => void;
	value: string;
}) {
	return (
		<Input
			aria-label={label}
			placeholder={label}
			value={value}
			onChange={onChange}
			leftIcon={<Search />}
			classNames={{
				field: "h-8 rounded-lg bg-card",
				input: "text-[13px]",
				leftIcon: "[&_svg]:size-3.5",
				root: "gap-0",
			}}
		/>
	);
}

export function rowClass(selected: boolean): string {
	return cn(
		"flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none transition-colors",
		"focus-visible:ring-2 focus-visible:ring-ring",
		selected ? "bg-line2 text-ink" : "text-ink hover:bg-line2/60",
	);
}

/** Name + right-aligned mono time over a one-line muted preview. */
export function RowText({
	preview,
	time,
	title,
}: {
	preview?: string | undefined;
	time?: string | undefined;
	title: string;
}) {
	return (
		<span className="min-w-0 flex-1">
			<span className="flex items-baseline justify-between gap-2">
				<span className="truncate text-[13px] font-medium">{title}</span>
				{time === undefined ? null : (
					<span className="shrink-0 font-mono text-xs text-muted-foreground">{time}</span>
				)}
			</span>
			{preview === undefined || preview.length === 0 ? null : (
				<span className="block truncate text-xs text-muted-foreground">{preview}</span>
			)}
		</span>
	);
}
