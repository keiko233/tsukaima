"use client";

import {
	Activity,
	ChartNoAxesColumn,
	Folder,
	Image,
	List,
	MessageSquare,
	Mic,
	Monitor,
	MonitorSmartphone,
	Plug,
	Puzzle,
	Settings,
	Shield,
	Smile,
	Terminal,
	type LucideIcon,
} from "lucide-react";
import type { PluginPanelIcon } from "@tsukaima/sdk/ui";

const ICON_MAP: Record<PluginPanelIcon, LucideIcon> = {
	activity: Activity,
	chart: ChartNoAxesColumn,
	folder: Folder,
	image: Image,
	list: List,
	message: MessageSquare,
	mic: Mic,
	monitor: Monitor,
	"monitor-smartphone": MonitorSmartphone,
	plug: Plug,
	puzzle: Puzzle,
	settings: Settings,
	shield: Shield,
	sticker: Smile,
	terminal: Terminal,
};

export function resolvePluginLucideIcon(icon: PluginPanelIcon | undefined): LucideIcon {
	return icon === undefined ? Puzzle : ICON_MAP[icon];
}

export function PluginPanelIconGlyph({
	className = "size-4",
	icon,
}: {
	readonly className?: string;
	readonly icon?: PluginPanelIcon;
}) {
	const Icon = resolvePluginLucideIcon(icon);
	return <Icon aria-hidden="true" className={className} />;
}
