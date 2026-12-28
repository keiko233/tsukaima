"use client";

import { MessageSquare } from "lucide-react";
import { m } from "@/paraglide/messages";
import { ChatSidebar } from "../chat-sidebar";
import type { Destination } from "./types";

export const chatsDestination: Destination = {
	id: "chats",
	icon: MessageSquare,
	label: () => m.shell_nav_chats(),
	to: { to: "/" },
	match: (pathname) => pathname === "/" || pathname.startsWith("/chat/"),
	isDetail: (pathname) => pathname.startsWith("/chat/"),
	Sidebar: ChatSidebar,
};
