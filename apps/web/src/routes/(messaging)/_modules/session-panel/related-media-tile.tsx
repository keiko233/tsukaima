"use client";

import { Link } from "@tanstack/react-router";
import { FileAudio, FileText, Film, Image as ImageIcon, Play } from "lucide-react";
import { useState } from "react";
import type { MemoryScope } from "@tsukaima/contracts";
import { runtimeUrl } from "@/lib/runtime-url";
import { m } from "@/paraglide/messages";

export function memoryScopeLabel(scope: MemoryScope): string {
	switch (scope) {
		case "user":
			return m.library_memories_scope_user();
		case "conversation":
			return m.library_memories_scope_conversation();
		case "project":
			return m.library_memories_scope_project();
		case "persona":
			return m.library_memories_scope_persona();
		case "global":
			return m.library_memories_scope_global();
		case "ephemeral":
			return m.library_memories_scope_ephemeral();
	}
}

export function RelatedMediaTile({
	item,
}: {
	readonly item: { readonly id: string; readonly kind: string };
}) {
	const [failed, setFailed] = useState(false);
	const src = runtimeUrl(`/media/${encodeURIComponent(item.id)}`);

	const renderBody = () => {
		if (item.kind === "video") {
			if (failed) {
				return (
					<div className="grid size-full place-items-center text-muted-foreground">
						<Film aria-hidden="true" className="size-5" />
					</div>
				);
			}
			return (
				<div className="relative size-full">
					<video
						src={src}
						preload="metadata"
						muted
						playsInline
						onError={() => setFailed(true)}
						className="size-full object-cover"
					/>
					<span
						aria-hidden="true"
						className="pointer-events-none absolute right-1.5 bottom-1.5 inline-flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-raised"
					>
						<Play className="size-3 fill-current" />
					</span>
				</div>
			);
		}
		if (item.kind === "audio") {
			return (
				<div className="grid size-full place-items-center text-muted-foreground">
					<FileAudio aria-hidden="true" className="size-5" />
				</div>
			);
		}
		if (item.kind !== "image" && item.kind !== "sticker") {
			return (
				<div className="grid size-full place-items-center text-muted-foreground">
					<FileText aria-hidden="true" className="size-5" />
				</div>
			);
		}
		if (failed) {
			return (
				<div className="grid size-full place-items-center text-muted-foreground">
					<ImageIcon aria-hidden="true" className="size-5" />
				</div>
			);
		}
		return (
			<img
				src={src}
				alt={item.kind}
				loading="lazy"
				onError={() => setFailed(true)}
				className="size-full object-cover"
			/>
		);
	};

	return (
		<Link
			params={{ mediaId: item.id }}
			to="/library/media/$mediaId"
			aria-label={item.kind}
			className="block aspect-square overflow-hidden rounded-lg border border-border bg-sunk hover:border-line2"
		>
			{renderBody()}
		</Link>
	);
}
