"use client";

import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
} from "@tsukaima/ui/components/editorial/select";

export interface FieldSelectOption {
	readonly label: string;
	readonly value: string;
	readonly disabled?: boolean;
}

/**
 * Select for dense forms and plugin panels. Every select goes through the ui-sdk backed
 * `EditorialSelect`, so keyboard behaviour, focus and typeahead stay identical everywhere.
 */
export function FieldSelect({
	className,
	disabled,
	label,
	onChange,
	options,
	value,
}: {
	readonly className?: string;
	readonly disabled?: boolean;
	readonly label: string;
	readonly onChange: (value: string) => void;
	readonly options: readonly FieldSelectOption[];
	readonly value: string;
}) {
	return (
		<EditorialSelect
			{...(disabled === undefined ? {} : { disabled })}
			value={value}
			onValueChange={onChange}
		>
			<EditorialSelectTrigger
				aria-label={label}
				variant="field"
				{...(className === undefined ? {} : { className })}
			>
				<EditorialSelectValue />
			</EditorialSelectTrigger>
			<EditorialSelectContent>
				{options.map((option) => (
					<EditorialSelectItem
						key={option.value}
						label={option.label}
						value={option.value}
						{...(option.disabled === undefined ? {} : { disabled: option.disabled })}
					>
						{option.label}
					</EditorialSelectItem>
				))}
			</EditorialSelectContent>
		</EditorialSelect>
	);
}
