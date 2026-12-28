"use client";

import {
	Menu as UiMenu,
	MenuContent as UiMenuContent,
	MenuGroup as UiMenuGroup,
	MenuGroupLabel as UiMenuGroupLabel,
	MenuItem as UiMenuItem,
	MenuRadioGroup as UiMenuRadioGroup,
	MenuRadioItem as UiMenuRadioItem,
	MenuSeparator as UiMenuSeparator,
	MenuTrigger as UiMenuTrigger,
} from "@ui-sdk/react/menu";
import {
	Drawer as UiDrawer,
	DrawerBackdrop as UiDrawerBackdrop,
	DrawerClose as UiDrawerClose,
	DrawerContent as UiDrawerContent,
	DrawerHandle as UiDrawerHandle,
	DrawerTitle as UiDrawerTitle,
} from "@ui-sdk/react/drawer";
import { Check, X } from "lucide-react";
import {
	cloneElement,
	createContext,
	isValidElement,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
	type ComponentProps,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	type Ref,
} from "react";
import { handleCompactMenuKeyDown } from "../lib/compact-menu-keys.ts";
import { useCompactViewport } from "../lib/hooks/use-compact.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { IconButton } from "./icon-button.tsx";
import { Kbd } from "./kbd.tsx";

export const menuMessages = {
	moreActions: "More actions",
	close: "Close",
	dragHandle: "Resize menu",
};

export type MenuMessages = typeof menuMessages;

interface MenuInternalContextValue {
	compact: boolean;
	open: boolean;
	setOpen: (open: boolean) => void;
}

const MenuInternalContext = createContext<MenuInternalContextValue | null>(null);

export interface MenuProps {
	open?: boolean;
	defaultOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	children: ReactNode;
}

export function Menu({
	open: controlledOpen,
	defaultOpen = false,
	onOpenChange,
	children,
}: MenuProps) {
	const compact = useCompactViewport();
	const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
	const open = controlledOpen ?? uncontrolledOpen;

	const setOpen = useCallback(
		(next: boolean) => {
			if (controlledOpen === undefined) setUncontrolledOpen(next);
			onOpenChange?.(next);
		},
		[controlledOpen, onOpenChange],
	);

	const ctx = useMemo(() => ({ compact, open, setOpen }), [compact, open, setOpen]);

	if (compact) {
		return (
			<MenuInternalContext.Provider value={ctx}>
				<UiDrawer open={open} onOpenChange={(next) => setOpen(next)} side="bottom" modal>
					{children}
				</UiDrawer>
			</MenuInternalContext.Provider>
		);
	}

	return (
		<MenuInternalContext.Provider value={ctx}>
			<UiMenu open={open} onOpenChange={(next) => setOpen(next)}>
				{children}
			</UiMenu>
		</MenuInternalContext.Provider>
	);
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
	if (typeof ref === "function") ref(value);
	else if (ref !== undefined && ref !== null) {
		(ref as { current: T | null }).current = value;
	}
}

function composeRefs<T>(a: Ref<T> | undefined, b: Ref<T> | undefined): Ref<T> | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return (value: T | null) => {
		setRef(a, value);
		setRef(b, value);
	};
}

export function MenuTrigger({
	render,
	children,
	onClick,
	ref,
	disabled,
	className,
	...props
}: ComponentProps<typeof UiMenuTrigger>) {
	const ctx = useContext(MenuInternalContext);

	if (ctx?.compact) {
		const toggle = () => {
			if (disabled) return;
			ctx.setOpen(!ctx.open);
		};
		if (
			render &&
			isValidElement<{
				onClick?: (event: MouseEvent<HTMLElement>) => void;
				ref?: Ref<HTMLElement>;
				disabled?: boolean;
				className?: string;
				"aria-expanded"?: boolean;
				"aria-haspopup"?: string;
			}>(render)
		) {
			const originalOnClick = render.props.onClick;
			const mergedRef = composeRefs(ref as Ref<HTMLElement> | undefined, render.props.ref);
			const elementProps = {
				...props,
				...(disabled !== undefined
					? { disabled }
					: render.props.disabled !== undefined
						? { disabled: render.props.disabled }
						: {}),
				className: cn(
					render.props.className,
					typeof className === "string" ? className : undefined,
				),
				"aria-expanded": ctx.open,
				"aria-haspopup": "dialog" as const,
				...(mergedRef !== undefined ? { ref: mergedRef } : {}),
				onClick: (event: MouseEvent<HTMLElement>) => {
					originalOnClick?.(event);
					if (event.defaultPrevented) return;
					(onClick as ((event: MouseEvent<HTMLElement>) => void) | undefined)?.(event);
					if (event.defaultPrevented) return;
					if (disabled || render.props.disabled) return;
					toggle();
				},
			};
			return cloneElement(render, elementProps);
		}
		return (
			<button
				{...(props as ComponentProps<"button">)}
				ref={ref as Ref<HTMLButtonElement> | undefined}
				type="button"
				disabled={disabled}
				aria-expanded={ctx.open}
				aria-haspopup="dialog"
				className={typeof className === "string" ? className : undefined}
				onClick={(event) => {
					(onClick as ((event: MouseEvent<HTMLButtonElement>) => void) | undefined)?.(event);
					if (event.defaultPrevented) return;
					toggle();
				}}
			>
				{typeof children === "function" ? null : children}
			</button>
		);
	}

	return (
		<UiMenuTrigger
			{...props}
			ref={ref}
			disabled={disabled}
			className={className}
			onClick={onClick}
			render={render}
		>
			{children}
		</UiMenuTrigger>
	);
}

export interface MenuContentProps extends Omit<
	ComponentProps<typeof UiMenuContent>,
	"className" | "side" | "align" | "title"
> {
	side?: "top" | "right" | "bottom" | "left";
	align?: "start" | "center" | "end";
	title?: ReactNode;
	labels?: Partial<MenuMessages>;
	className?: string;
	children: ReactNode;
}

export function MenuContent({
	side = "bottom",
	align = "end",
	sideOffset = 6,
	title,
	labels,
	className,
	children,
	...props
}: MenuContentProps) {
	const ctx = useContext(MenuInternalContext);
	const t = useMessages("menu", menuMessages, labels);
	const typeaheadRef = useRef({ text: "", timer: 0 });

	if (ctx?.compact) {
		return (
			<>
				<UiDrawerBackdrop className="fixed inset-0 z-60 bg-scrim transition-opacity duration-220 ease-drawer data-starting-style:opacity-0 data-ending-style:opacity-0" />
				<UiDrawerContent
					initialFocus='[role="menuitem"]:not([disabled]):not([aria-disabled="true"])'
					onKeyDown={(event) => handleCompactMenuKeyDown(event, typeaheadRef)}
					className={cn(
						"flex max-h-[85dvh] w-full flex-col rounded-t-2xl border-t border-border bg-card pb-[max(20px,env(safe-area-inset-bottom))] text-ink shadow-overlay outline-none",
						className,
					)}
				>
					<div className="flex shrink-0 justify-center pt-2 pb-1">
						<UiDrawerHandle
							aria-label={t("dragHandle")}
							className="h-1 w-9 rounded-full bg-line2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
						/>
					</div>
					<header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
						<UiDrawerTitle className="min-w-0 flex-1 truncate text-base font-semibold text-ink">
							{title ?? t("moreActions")}
						</UiDrawerTitle>
						<UiDrawerClose render={<IconButton label={t("close")} size="md" icon={<X />} />} />
					</header>
					<div role="menu" className="min-h-0 flex-1 overflow-y-auto p-2">
						{children}
					</div>
				</UiDrawerContent>
			</>
		);
	}

	return (
		<UiMenuContent
			{...props}
			side={side}
			align={align}
			sideOffset={sideOffset}
			className={cn(
				"z-60 max-h-[calc(100dvh-2rem)] min-w-45 max-w-[calc(100vw-2rem)] overflow-auto rounded-xl border border-border bg-card p-1 text-ink shadow-floating outline-none",
				"transition-opacity duration-160 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
				className,
			)}
		>
			{children}
		</UiMenuContent>
	);
}

export function MenuGroup({
	className,
	...props
}: ComponentProps<typeof UiMenuGroup> & { className?: string }) {
	const ctx = useContext(MenuInternalContext);
	if (ctx?.compact) {
		return (
			<div className={cn("flex flex-col", className)}>
				{typeof props.children === "function" ? null : props.children}
			</div>
		);
	}
	return <UiMenuGroup {...props} className={className} />;
}

export function MenuGroupLabel({
	className,
	...props
}: ComponentProps<typeof UiMenuGroupLabel> & { className?: string }) {
	const ctx = useContext(MenuInternalContext);
	const classes = cn("px-2 py-1 text-xs font-medium text-muted-foreground", className);
	if (ctx?.compact) {
		return (
			<div className={classes}>{typeof props.children === "function" ? null : props.children}</div>
		);
	}
	return <UiMenuGroupLabel {...props} className={classes} />;
}

export function MenuSeparator({
	className,
	...props
}: ComponentProps<typeof UiMenuSeparator> & { className?: string }) {
	const ctx = useContext(MenuInternalContext);
	const classes = cn("my-1 h-px bg-border", className);
	if (ctx?.compact) {
		return <div aria-hidden="true" className={classes} />;
	}
	return <UiMenuSeparator {...props} className={classes} />;
}

export interface MenuItemProps {
	icon?: ReactNode;
	destructive?: boolean;
	shortcut?: string;
	disabled?: boolean;
	onSelect?: () => void;
	render?: ReactElement;
	className?: string;
	children: ReactNode;
}

export function MenuItem({
	icon,
	destructive = false,
	shortcut,
	disabled,
	onSelect,
	render,
	className,
	children,
}: MenuItemProps) {
	const ctx = useContext(MenuInternalContext);
	const itemClass = cn(
		"flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm outline-none transition-colors duration-120 touch:min-h-11",
		"data-highlighted:bg-hover hover:bg-hover data-disabled:pointer-events-none data-disabled:opacity-45 disabled:pointer-events-none disabled:opacity-45",
		destructive ? "text-destructive" : "text-ink",
		className,
	);

	const content = (
		<>
			{icon !== undefined ? (
				<span
					aria-hidden="true"
					className={cn(
						"inline-flex size-4 shrink-0 items-center justify-center [&>svg]:size-4",
						destructive ? "text-destructive" : "text-muted-foreground",
					)}
				>
					{icon}
				</span>
			) : null}
			<span className="min-w-0 flex-1 truncate">{children}</span>
			{shortcut !== undefined ? <Kbd keys={shortcut} className="ms-auto" /> : null}
		</>
	);

	if (ctx?.compact) {
		const handlePress = () => {
			if (disabled) return;
			onSelect?.();
			ctx.setOpen(false);
		};
		if (
			render &&
			isValidElement<{
				className?: string;
				role?: string;
				tabIndex?: number;
				onClick?: (event: MouseEvent<HTMLElement>) => void;
				children?: ReactNode;
			}>(render)
		) {
			const originalOnClick = render.props.onClick;
			return cloneElement(render, {
				className: cn(itemClass, render.props.className),
				role: "menuitem",
				tabIndex: -1,
				onClick: (event: MouseEvent<HTMLElement>) => {
					originalOnClick?.(event);
					if (event.defaultPrevented) return;
					handlePress();
				},
				children: content,
			});
		}
		return (
			<button
				type="button"
				role="menuitem"
				tabIndex={-1}
				disabled={disabled}
				onClick={handlePress}
				className={itemClass}
			>
				{content}
			</button>
		);
	}

	return (
		<UiMenuItem
			{...(disabled === undefined ? {} : { disabled })}
			{...(destructive ? { destructive: true } : {})}
			{...(onSelect === undefined ? {} : { onSelect })}
			{...(render === undefined ? {} : { render })}
			className={itemClass}
		>
			{content}
		</UiMenuItem>
	);
}

interface MenuRadioGroupContextValue {
	value: string | null;
	onValueChange: (value: string) => void;
}

const MenuRadioGroupContext = createContext<MenuRadioGroupContextValue | null>(null);

export interface MenuRadioGroupProps {
	value?: string | null;
	defaultValue?: string | null;
	onValueChange?: (value: string) => void;
	name?: string;
	className?: string;
	children: ReactNode;
}

export function MenuRadioGroup({
	value: controlledValue,
	defaultValue = null,
	onValueChange,
	name,
	className,
	children,
}: MenuRadioGroupProps) {
	const ctx = useContext(MenuInternalContext);
	const [uncontrolled, setUncontrolled] = useState<string | null>(defaultValue);
	const current = controlledValue !== undefined ? controlledValue : uncontrolled;

	const handleChange = useCallback(
		(next: string) => {
			if (controlledValue === undefined) setUncontrolled(next);
			onValueChange?.(next);
		},
		[controlledValue, onValueChange],
	);

	const radioCtx = useMemo(
		() => ({ value: current, onValueChange: handleChange }),
		[current, handleChange],
	);

	if (ctx?.compact) {
		return (
			<MenuRadioGroupContext.Provider value={radioCtx}>
				<div role="radiogroup" className={cn("flex flex-col", className)}>
					{children}
				</div>
			</MenuRadioGroupContext.Provider>
		);
	}

	return (
		<MenuRadioGroupContext.Provider value={radioCtx}>
			<UiMenuRadioGroup
				value={current}
				{...(name === undefined ? {} : { name })}
				onValueChange={(next) => {
					if (typeof next === "string") handleChange(next);
				}}
				className={className}
			>
				{children}
			</UiMenuRadioGroup>
		</MenuRadioGroupContext.Provider>
	);
}

export interface MenuRadioItemProps {
	value: string;
	disabled?: boolean;
	className?: string;
	children: ReactNode;
}

export function MenuRadioItem({
	value,
	disabled,
	className,
	children,
}: MenuRadioItemProps) {
	const ctx = useContext(MenuInternalContext);
	const radioCtx = useContext(MenuRadioGroupContext);
	const checked = radioCtx?.value === value;
	const itemClass = cn(
		"flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm text-ink outline-none transition-colors duration-120 touch:min-h-11",
		"data-highlighted:bg-hover hover:bg-hover data-disabled:pointer-events-none data-disabled:opacity-45 disabled:pointer-events-none disabled:opacity-45",
		className,
	);

	const content = (
		<>
			<span className="inline-flex size-4 shrink-0 items-center justify-center text-accent-ink">
				{checked ? <Check aria-hidden="true" className="size-3.5" /> : null}
			</span>
			<span className="min-w-0 flex-1 truncate">{children}</span>
		</>
	);

	if (ctx?.compact) {
		return (
			<button
				type="button"
				role="menuitemradio"
				aria-checked={checked}
				tabIndex={-1}
				disabled={disabled}
				onClick={() => {
					if (disabled) return;
					radioCtx?.onValueChange(value);
					ctx.setOpen(false);
				}}
				className={itemClass}
			>
				{content}
			</button>
		);
	}

	return (
		<UiMenuRadioItem
			value={value}
			{...(disabled === undefined ? {} : { disabled })}
			className={itemClass}
		>
			{content}
		</UiMenuRadioItem>
	);
}
