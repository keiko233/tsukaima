"use client";

import { Users } from "lucide-react";
import { m } from "@/paraglide/messages";
import { ContactsSidebar } from "../../directory/contacts-sidebar";
import type { Destination } from "./types";

export const contactsDestination: Destination = {
	id: "contacts",
	icon: Users,
	label: () => m.shell_nav_contacts(),
	to: { to: "/contacts" },
	match: (pathname) =>
		pathname === "/contacts" ||
		pathname.startsWith("/contacts/") ||
		pathname === "/users" ||
		pathname.startsWith("/users/") ||
		pathname === "/groups" ||
		pathname.startsWith("/groups/") ||
		pathname === "/requests" ||
		pathname.startsWith("/requests/"),
	isDetail: (pathname) =>
		pathname.startsWith("/contacts/people/") ||
		pathname.startsWith("/contacts/groups/") ||
		pathname.startsWith("/contacts/requests/") ||
		pathname.startsWith("/users/") ||
		pathname.startsWith("/groups/") ||
		pathname.startsWith("/requests/"),
	Sidebar: ContactsSidebar,
};
