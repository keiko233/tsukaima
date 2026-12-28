import { chatsDestination } from "./chats";
import { contactsDestination } from "./contacts";
import { inboxDestination } from "./inbox";
import { libraryDestination } from "./library";
import { pluginsDestination } from "./plugins";
import { settingsDestination } from "./settings";
import { tasksDestination } from "./tasks";
import type { Destination } from "./types";
import { workspaceDestination } from "./workspace";

export type { Destination, DestinationId } from "./types";

/**
 * Fixed primary destinations in IA-01 order.
 */
export const PRIMARY_DESTINATIONS: readonly Destination[] = [
	inboxDestination,
	chatsDestination,
	workspaceDestination,
	tasksDestination,
	libraryDestination,
	contactsDestination,
];

/**
 * Bottom-pinned fixed destinations in IA-03 order (after pinned plugins).
 */
export const BOTTOM_DESTINATIONS: readonly Destination[] = [
	pluginsDestination,
	settingsDestination,
];

export const ALL_DESTINATIONS: readonly Destination[] = [
	...PRIMARY_DESTINATIONS,
	...BOTTOM_DESTINATIONS,
];

export const MOBILE_TAB_DESTINATIONS: readonly Destination[] = [
	inboxDestination,
	chatsDestination,
	workspaceDestination,
	tasksDestination,
];

export function resolveDestination(pathname: string): Destination | null {
	return ALL_DESTINATIONS.find((destination) => destination.match(pathname)) ?? null;
}
