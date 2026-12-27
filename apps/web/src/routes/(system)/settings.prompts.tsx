import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { PromptSettings } from "./_modules/prompt-settings";
import { m } from "@/paraglide/messages";

export const Route = createFileRoute("/(system)/settings/prompts")({
	component: () => (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.prompts_title()} />
			<PromptSettings />
		</div>
	),
});
