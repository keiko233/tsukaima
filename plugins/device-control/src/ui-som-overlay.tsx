"use client";

import type { DeviceActionStep, DeviceUiNode } from "@tsukaima/contracts";
import { Button, Tag, usePluginI18n } from "@tsukaima/sdk/ui";

const SOM_AXIS_TICKS = [200, 400, 600, 800] as const;

export function DeviceSomVectorOverlay(props: {
	readonly hoveredNode: DeviceUiNode | null;
	readonly interactive: boolean;
	readonly nodes: readonly DeviceUiNode[];
	readonly onHoverNode: (node: DeviceUiNode | null) => void;
	readonly onTriggerA11y: (steps: readonly DeviceActionStep[]) => void;
}) {
	const t = usePluginI18n();
	const { hoveredNode, interactive, nodes, onHoverNode, onTriggerA11y } = props;

	return (
		<>
			<svg
				aria-hidden="true"
				className="pointer-events-none absolute inset-0 size-full"
				preserveAspectRatio="none"
				viewBox="0 0 1000 1000"
			>
				{SOM_AXIS_TICKS.map((tick) => (
					<g key={tick}>
						<line
							className="stroke-accent-line"
							strokeDasharray="8 8"
							strokeWidth="1.4"
							x1={tick}
							x2={tick}
							y1={0}
							y2={1000}
						/>
						<line
							className="stroke-accent-line"
							strokeDasharray="8 8"
							strokeWidth="1.4"
							x1={0}
							x2={1000}
							y1={tick}
							y2={tick}
						/>
					</g>
				))}

				{nodes.slice(0, 120).map((node) => {
					const isHovered = hoveredNode?.ref === node.ref;
					const strokeClass = node.interactive ? "stroke-accent-ink" : "stroke-warning";
					const fillClass = isHovered
						? node.interactive
							? "fill-accent-soft"
							: "fill-warning-soft"
						: "fill-none";

					return (
						<rect
							key={node.ref}
							className={`${strokeClass} ${fillClass}`}
							fillOpacity={isHovered ? 0.35 : 0}
							height={Math.max(6, node.bounds.height)}
							rx={8}
							strokeWidth={isHovered ? 3 : 2}
							width={Math.max(6, node.bounds.width)}
							x={node.bounds.x}
							y={node.bounds.y}
						/>
					);
				})}
			</svg>

			{nodes.slice(0, 80).map((node) => {
				const isHovered = hoveredNode?.ref === node.ref;
				const canClickA11y = interactive && node.enabled !== false;
				return (
					<div
						key={node.ref}
						className={`absolute -translate-y-full ${isHovered ? "z-20" : "z-10"}`}
						style={{
							left: `${Math.min(96, Math.max(0, node.bounds.x / 10))}%`,
							top: `${Math.min(99, Math.max(3, node.bounds.y / 10))}%`,
						}}
					>
						<Button
							size="sm"
							variant={isHovered ? "primary" : node.interactive ? "accent" : "secondary"}
							aria-label={`${node.ref} ${node.role}${node.label ? ` ${node.label}` : ""}`}
							onClick={(event) => {
								event.stopPropagation();
								if (!canClickA11y) return;
								onTriggerA11y([
									{
										action: node.editable ? "focus" : "click",
										kind: "a11y",
										targetRef: node.ref,
									},
								]);
							}}
							onContextMenu={(event) => {
								event.preventDefault();
								event.stopPropagation();
								if (!canClickA11y) return;
								onTriggerA11y([
									{
										action: node.scrollable ? "scroll_forward" : "long_click",
										kind: "a11y",
										targetRef: node.ref,
									},
								]);
							}}
							onPointerEnter={() => onHoverNode(node)}
							onPointerLeave={() => {
								if (hoveredNode?.ref === node.ref) onHoverNode(null);
							}}
						>
							<span className="font-mono text-xs">{node.ref}</span>
						</Button>
					</div>
				);
			})}

			{hoveredNode !== null ? (
				<div className="pointer-events-none absolute right-2 bottom-2 left-2 z-30 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-primary px-3 py-1.5 text-xs text-primary-foreground shadow-floating">
					<div className="flex flex-wrap items-center gap-1.5">
						<Tag mono>{hoveredNode.ref}</Tag>
						<span className="font-mono">{hoveredNode.role}</span>
						{hoveredNode.label ? (
							<span className="max-w-70 truncate font-medium">
								{hoveredNode.label}
							</span>
						) : null}
						{hoveredNode.resourceId ? (
							<code className="max-w-55 truncate font-mono text-xs">{hoveredNode.resourceId}</code>
						) : null}
					</div>
					<span className="font-mono text-xs tabular-nums">
						{hoveredNode.actions && hoveredNode.actions.length > 0
							? `${t.t("console_a11y_actions_label")}: ${hoveredNode.actions.join(" · ")}`
							: `(${hoveredNode.bounds.x}, ${hoveredNode.bounds.y})`}
					</span>
				</div>
			) : null}
		</>
	);
}
