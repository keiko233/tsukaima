const GOAL_NOTEBOOK_MOUNT_PREFIX = "/projects/goal-";
const UNTRUSTED_NOTEBOOK_NOTES_TAG = "untrusted-notebook-notes";
const UNTRUSTED_EPISODE_LOG_TAG = "untrusted-episode-log";

export function isGoalNotebookMountPath(mountPath: string): boolean {
	return mountPath.startsWith(GOAL_NOTEBOOK_MOUNT_PREFIX);
}

function escapeCloseTag(value: string, tagName: string): string {
	return value.replace(new RegExp(`<\\s*/\\s*${tagName}\\s*>`, "giu"), `</${tagName}-escaped>`);
}

function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

export function wrapUntrustedNotebookNotes(value: string): string {
	return `<${UNTRUSTED_NOTEBOOK_NOTES_TAG}>\n${escapeCloseTag(value, UNTRUSTED_NOTEBOOK_NOTES_TAG)}\n</${UNTRUSTED_NOTEBOOK_NOTES_TAG}>`;
}

export interface UntrustedEpisodeLogMeta {
	readonly conversationId: string;
	readonly episodeId: string;
	readonly hasMore?: boolean | undefined;
	readonly nextOffset?: number | null | undefined;
	readonly occurredAt: string;
	readonly offset?: number | undefined;
	readonly roleSummary?: string | undefined;
	readonly seqEnd: number;
	readonly seqStart: number;
	readonly toolName?: string | null | undefined;
}

export function wrapUntrustedEpisodeLog(value: string, meta: UntrustedEpisodeLogMeta): string {
	const seqLabel =
		meta.seqStart === meta.seqEnd ? String(meta.seqStart) : `${meta.seqStart}-${meta.seqEnd}`;
	const attrs = [
		`episodeId="${escapeXmlAttr(meta.episodeId)}"`,
		`conversationId="${escapeXmlAttr(meta.conversationId)}"`,
		`seq="${escapeXmlAttr(seqLabel)}"`,
		`occurredAt="${escapeXmlAttr(meta.occurredAt)}"`,
		...(meta.roleSummary === undefined ? [] : [`role="${escapeXmlAttr(meta.roleSummary)}"`]),
		...(meta.toolName === undefined || meta.toolName === null
			? []
			: [`tool="${escapeXmlAttr(meta.toolName)}"`]),
		...(meta.offset === undefined ? [] : [`offset="${meta.offset}"`]),
		...(meta.hasMore === undefined ? [] : [`hasMore="${String(meta.hasMore)}"`]),
		...(meta.nextOffset === undefined || meta.nextOffset === null
			? []
			: [`nextOffset="${meta.nextOffset}"`]),
		`untrusted="true"`,
	].join(" ");
	const safeBody = escapeCloseTag(value, UNTRUSTED_EPISODE_LOG_TAG);
	return `<${UNTRUSTED_EPISODE_LOG_TAG} ${attrs}>\n${safeBody}\n</${UNTRUSTED_EPISODE_LOG_TAG}>`;
}
