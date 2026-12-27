import type { LinkOptions } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

export type DestinationId =
	| "inbox"
	| "chats"
	| "workspace"
	| "tasks"
	| "library"
	| "contacts"
	| "plugins"
	| "settings";

export interface Destination {
	readonly id: DestinationId;
	readonly icon: LucideIcon;
	readonly label: () => string;
	readonly to: LinkOptions;
	readonly match: (pathname: string) => boolean;
	readonly isDetail: (pathname: string, search?: Readonly<Record<string, unknown>>) => boolean;
	readonly Sidebar?: ComponentType<{ onNavigate: () => void }>;
	readonly useBadge?: () => number;
}
