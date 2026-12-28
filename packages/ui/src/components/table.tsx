"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface TableColumn<Row> {
	id: string;
	header: ReactNode;
	width?: string;
	align?: "start" | "end";
	cell: (row: Row) => ReactNode;
}

export interface TableProps<Row> extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
	label: string;
	columns: readonly TableColumn<Row>[];
	rows: readonly Row[];
	rowKey: (row: Row) => string;
	selectedKey?: string;
	layout?: "auto" | "fixed";
	onRowActivate?: (row: Row) => void;
}

export function Table<Row>({
	label,
	columns,
	rows,
	rowKey,
	selectedKey,
	layout = "auto",
	onRowActivate,
	className,
	...rest
}: TableProps<Row>) {
	return (
		<div
			{...rest}
			className={cn(
				"min-w-0 overflow-x-auto rounded-xl border border-border bg-card",
				className,
			)}
		>
			<table
				aria-label={label}
				className={cn("w-full border-collapse text-start", layout === "fixed" && "table-fixed")}
			>
				<thead>
					<tr className="border-b border-border">
						{columns.map((column) => (
							<th
								key={column.id}
								scope="col"
								style={column.width ? { width: column.width } : undefined}
								className={cn(
									"px-4 py-2 text-xs font-medium text-muted-foreground whitespace-nowrap",
									column.align === "end" ? "text-end" : "text-start",
								)}
							>
								{column.header}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => {
						const key = rowKey(row);
						const selected = selectedKey !== undefined && key === selectedKey;
						return (
							<tr
								key={key}
								data-selected={selected || undefined}
								aria-selected={selectedKey !== undefined ? selected : undefined}
								onClick={onRowActivate ? () => onRowActivate(row) : undefined}
								className={cn(
									"border-b border-border last:border-b-0 transition-colors duration-120",
									selected ? "bg-accent-soft" : onRowActivate && "cursor-pointer hover:bg-hover",
								)}
							>
								{columns.map((column, colIndex) => {
									const content = column.cell(row);
									if (colIndex === 0) {
										return (
											<th
												key={column.id}
												scope="row"
												className={cn(
													"px-4 py-2 text-sm font-medium text-ink",
													column.align === "end" ? "text-end" : "text-start",
												)}
											>
												{content}
											</th>
										);
									}
									return (
										<td
											key={column.id}
											className={cn(
												"px-4 py-2 text-sm text-ink-soft",
												column.align === "end" ? "text-end" : "text-start",
											)}
										>
											{content}
										</td>
									);
								})}
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}
