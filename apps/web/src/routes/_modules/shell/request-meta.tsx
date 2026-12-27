import { UserPlus, Users, UserRoundCheck, type LucideIcon } from "lucide-react";
import type { RequestRow } from "@/lib/api";
import { m } from "@/paraglide/messages";

export function requestKindLabel(kind: RequestRow["kind"]): string {
	switch (kind) {
		case "friend":
			return m.friend_request();
		case "group-add":
			return m.group_add_request();
		case "group-invite":
			return m.group_invite_request();
	}
}

export function requestStatusLabel(status: RequestRow["status"]): string {
	switch (status) {
		case "pending":
			return m.request_pending();
		case "approved":
			return m.request_approved();
		case "rejected":
			return m.request_rejected();
		case "failed":
			return m.request_failed();
		case "uncertain":
			return m.request_uncertain();
	}
}

export function requestStatusClass(status: RequestRow["status"]): string {
	switch (status) {
		case "pending":
			return "text-warning";
		case "approved":
			return "text-muted-foreground";
		case "rejected":
			return "text-muted-foreground";
		case "failed":
			return "text-destructive";
		case "uncertain":
			return "text-warning";
	}
}

export function requestIcon(kind: RequestRow["kind"]): LucideIcon {
	switch (kind) {
		case "friend":
			return UserPlus;
		case "group-add":
			return UserRoundCheck;
		case "group-invite":
			return Users;
	}
}
