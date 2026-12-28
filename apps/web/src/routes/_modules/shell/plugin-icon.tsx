"use client";

import {
	Activity,
	AudioLines,
	BellRing,
	BookOpen,
	Brain,
	ChartNoAxesColumn,
	Film,
	Folder,
	History,
	Image,
	List,
	MessageCircle,
	MessageSquare,
	Mic,
	Monitor,
	MonitorSmartphone,
	Plug,
	Puzzle,
	ScanEye,
	Server,
	Settings,
	Shield,
	Smile,
	SquareTerminal,
	Terminal,
	type LucideIcon,
} from "lucide-react";
import type { PluginPanelIcon } from "@tsukaima/sdk/ui";

const ICON_MAP: Record<PluginPanelIcon, LucideIcon> = {
	activity: Activity,
	"audio-lines": AudioLines,
	"bell-ring": BellRing,
	"book-open": BookOpen,
	brain: Brain,
	chart: ChartNoAxesColumn,
	film: Film,
	folder: Folder,
	history: History,
	image: Image,
	list: List,
	message: MessageSquare,
	"message-circle": MessageCircle,
	mic: Mic,
	monitor: Monitor,
	"monitor-smartphone": MonitorSmartphone,
	plug: Plug,
	puzzle: Puzzle,
	"scan-eye": ScanEye,
	server: Server,
	settings: Settings,
	shield: Shield,
	smile: Smile,
	"square-terminal": SquareTerminal,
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
