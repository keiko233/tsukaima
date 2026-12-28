"use client";

import {
	MenuRadioGroup as UiMenuRadioGroup,
	MenuRadioItem as UiMenuRadioItem,
} from "@ui-sdk/react/menu";
import { Check } from "lucide-react";
import {
	createContext,
	useCallback,
	useContext,
	useMemo,
	useState,
	type ReactNode,
} from "react";
import { cn } from "../lib/utils.ts";
import { MenuInternalContext } from "./menu.tsx";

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
