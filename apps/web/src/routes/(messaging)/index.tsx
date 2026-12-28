import { createFileRoute } from "@tanstack/react-router";
import { ChatsEmptyState } from "./_modules/chats-view";

export const Route = createFileRoute("/(messaging)/")({ component: ChatsEmptyState });
