"use client";

import type { DeviceActionStep, DeviceUiNode } from "@tsukaima/contracts";
import { usePluginI18n } from "@tsukaima/sdk/ui";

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
							stroke="rgba(56, 189, 248, 0.45)"
							strokeDasharray="8 8"
							strokeWidth="1.4"
							x1={tick}
							x2={tick}
							y1={0}
							y2={1000}
						/>
						<line
							stroke="rgba(56, 189, 248, 0.45)"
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
					const stroke = node.interactive
						? isHovered
							? "#34d399"
							: "rgba(16, 185, 129, 0.85)"
						: isHovered
							? "#fbbf24"
							: "rgba(245, 158, 11, 0.75)";
					const fill = isHovered
						? node.interactive
							? "rgba(16, 185, 129, 0.16)"
							: "rgba(245, 158, 11, 0.14)"
						: "transparent";

					return (
						<rect
							key={node.ref}
							fill={fill}
							height={Math.max(6, node.bounds.height)}
							rx={4}
							stroke={stroke}
							strokeWidth={isHovered ? 3 : 1.8}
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
				const badgeColor = node.interactive
					? "bg-emerald-600/90 hover:bg-emerald-500 text-white border-emerald-300/60"
					: "bg-amber-600/85 hover:bg-amber-500 text-white border-amber-300/60";
				return (
					<button
						key={node.ref}
						className={`absolute z-10 -translate-y-full rounded border px-1 py-0 text-[10px] leading-4 font-mono shadow-sm transition-transform ${badgeColor} ${
							isHovered ? "z-20 scale-110 ring-1 ring-white" : ""
						} ${canClickA11y ? "cursor-pointer" : "cursor-default"}`}
						style={{
							left: `${Math.min(96, Math.max(0, node.bounds.x / 10))}%`,
							top: `${Math.min(99, Math.max(3, node.bounds.y / 10))}%`,
						}}
						title={`${node.ref} ${node.role}${node.label ? ` "${node.label}"` : ""}`}
						type="button"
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
						{node.ref}
					</button>
				);
			})}

			{hoveredNode !== null ? (
				<div className="pointer-events-none absolute right-2 bottom-2 left-2 z-30 flex flex-wrap items-center justify-between gap-2 rounded-md border border-white/15 bg-black/85 px-2.5 py-1.5 text-[11px] text-white shadow-lg backdrop-blur-xs">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="rounded bg-emerald-500/25 px-1.5 py-0.5 font-mono font-semibold text-emerald-300">
							{hoveredNode.ref}
						</span>
						<span className="font-mono text-sky-300">{hoveredNode.role}</span>
						{hoveredNode.label ? (
							<span className="max-w-[280px] truncate font-medium">
								&ldquo;{hoveredNode.label}&rdquo;
							</span>
						) : null}
						{hoveredNode.resourceId ? (
							<code className="max-w-[220px] truncate text-[10px] text-white/65">
								{hoveredNode.resourceId}
							</code>
						) : null}
					</div>
					<span className="font-mono text-[10px] text-white/70">
						{hoveredNode.actions && hoveredNode.actions.length > 0
							? `${t.t("console_a11y_actions_label")}: ${hoveredNode.actions.join(" · ")}`
							: `(${hoveredNode.bounds.x}, ${hoveredNode.bounds.y})`}
					</span>
				</div>
			) : null}
		</>
	);
}
