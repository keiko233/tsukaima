import { memo } from "react";
import { autolinksExtension } from "@tanstack/markdown/extensions/autolinks";
import { streamingMarkdownExtension } from "@tanstack/markdown/extensions/streaming";
import { Markdown, type MarkdownComponents } from "@tanstack/markdown/react";
import { cn } from "@tsukaima/ui/lib/utils";

const staticExtensions = [autolinksExtension()];
const streamingExtensions = [autolinksExtension(), streamingMarkdownExtension()];

const markdownComponents: MarkdownComponents = {
	a: ({ href, rel, target, ...props }) => {
		const external = typeof href === "string" && /^https?:\/\//i.test(href);
		return (
			<a
				{...props}
				href={href}
				rel={external ? "noopener noreferrer" : rel}
				target={external ? "_blank" : target}
			/>
		);
	},
	img: ({ alt }) => <span>{alt}</span>,
};

export const MessageText = memo(function MessageText({
	text,
	markdown = false,
	streaming = false,
	className,
}: {
	text: string;
	markdown?: boolean | undefined;
	streaming?: boolean | undefined;
	className?: string | undefined;
}) {
	if (!markdown) {
		return (
			<p
				className={cn(
					"w-full max-w-full min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
					className,
				)}
			>
				{text}
			</p>
		);
	}
	return (
		<div
			className={cn(
				"message-markdown w-full max-w-full min-w-0 break-words [overflow-wrap:anywhere]",
				className,
			)}
		>
			<Markdown
				allowHtml={false}
				components={markdownComponents}
				extensions={streaming ? streamingExtensions : staticExtensions}
				frontmatter={false}
				headingAnchors={false}
				headingIds={false}
			>
				{text}
			</Markdown>
		</div>
	);
});
