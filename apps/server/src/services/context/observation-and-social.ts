import { and, desc, eq, ne } from "drizzle-orm";
import {
	detectOverusedPhrases,
	detectRigidRhythm,
	formatLocalClock,
	formatLocalDateTime,
	LURK_MARKER,
	needsRepetitionRewrite,
	type TurnContextRequest,
} from "@tsukaima/core";
import type { ConversationPolicy } from "@tsukaima/contracts";
import { messages, type TsukaimaDatabase } from "@tsukaima/db";
import { queryCrossSession, renderCrossSession, type CrossSessionEntry } from "../cross-session.ts";
import {
	filterContextForPrincipal,
	formatAuthenticatedPrincipalTurn,
	type PrincipalIdentity,
	type ScopedContextItem,
} from "../security/multi-principal-acl.ts";
import { detectQuietFeedback, isLowSubstanceReaction } from "../social-profile.ts";
import { recentMessages, recentOutboundReplies, resolveContextSession } from "./session-queries.ts";
import {
	CHAT_OBSERVATION_HEADER,
	errorMessage,
	isSelfPokeNotice,
	OBSERVATION_HEADER,
	OBSERVATION_SNIPPET_LIMIT,
	observationSpeaker,
	QA_HEADER,
	QA_SNIPPET_LIMIT,
	SELF_LABEL,
	snippet,
	STICKER_CAPTION_MAX_CHARS,
	STICKER_HINT_MAX_ITEMS,
	STICKER_HINTS_HEADER,
	STICKER_PROMPT_MAX_CHARS,
	timeZoneOptions,
	type ContextRuntimeDeps,
	type PlatformSpeaker,
	type RunSpeakers,
	type StickerHintsPayload,
} from "./types.ts";

export async function renderObservationWindow(
	deps: ContextRuntimeDeps,
	database: TsukaimaDatabase,
	session: { chatKind: string; sessionId: string },
	budget: number,
	excludeIds: ReadonlySet<string>,
): Promise<{
	readonly recentSenders: readonly PlatformSpeaker[];
	readonly text: string | undefined;
}> {
	const rows = await recentMessages(
		database,
		session.sessionId,
		deps.observationLimit + excludeIds.size,
	);
	const group = session.chatKind === "group";
	const header = group ? OBSERVATION_HEADER : CHAT_OBSERVATION_HEADER;
	let observePokes = false;
	try {
		observePokes =
			group && (await deps.policyService.effectivePolicy(session.sessionId)).notices.pokeObserve;
	} catch {}
	const visible = rows
		.filter((row) => {
			if (excludeIds.size > 0) {
				if (row.id.length > 0 && excludeIds.has(row.id)) return false;
				if (row.platformMessageId !== null && excludeIds.has(row.platformMessageId)) return false;
			}
			if (row.direction !== "system") return true;
			return observePokes && row.kind === "notice" && isSelfPokeNotice(row.rawRefJson);
		})
		.slice(-deps.observationLimit);
	const recentSenders: PlatformSpeaker[] = [];
	const seenSenderIds = new Set<string>();
	for (const row of visible) {
		if (row.direction !== "inbound") continue;
		const platformId = row.senderExternalId?.trim();
		if (platformId === undefined || platformId.length === 0 || seenSenderIds.has(platformId)) {
			continue;
		}
		seenSenderIds.add(platformId);
		const name = row.senderDisplayName?.trim() || undefined;
		recentSenders.push(name === undefined ? { platformId } : { name, platformId });
	}
	const lines: string[] = [];
	let used = header.length + 1;
	for (const row of visible.toReversed()) {
		const text = snippet(row.contentText ?? "", OBSERVATION_SNIPPET_LIMIT);
		if (text.length === 0) continue;
		const at = Date.parse(row.occurredAt);
		const clock = Number.isFinite(at)
			? `[${formatLocalClock(at, timeZoneOptions(deps.timeZone))}] `
			: "";
		const speaker =
			row.direction === "outbound" && row.senderExternalId !== "webui-admin"
				? SELF_LABEL
				: observationSpeaker(row.senderDisplayName, row.senderExternalId ?? row.senderUserId);
		const msgRef =
			row.direction === "inbound" &&
			row.platformMessageId !== null &&
			row.platformMessageId.trim().length > 0
				? ` [msg:${row.platformMessageId.trim()}]`
				: "";
		const line = `${clock}${speaker}: ${text}${msgRef}`;
		if (used + line.length + 1 > budget) break;
		lines.push(line);
		used += line.length + 1;
	}
	if (lines.length === 0) return { recentSenders, text: undefined };
	return { recentSenders, text: [header, ...lines.toReversed()].join("\n") };
}

export function filterCrossSessionEntriesByAcl(
	entries: readonly CrossSessionEntry[],
	session: { readonly chatKind: string; readonly sessionId: string },
	principal: PrincipalIdentity,
	options: { readonly allowPrivateTextInGroup?: boolean } = {},
): readonly CrossSessionEntry[] {
	if (entries.length === 0) return entries;
	const isGroup = session.chatKind === "group";
	const scoped: ScopedContextItem[] = entries.map((entry, idx) => {
		const id = `${entry.conversationId}#${idx}`;
		if (isGroup && entry.kind === "private" && !entry.redacted) {
			return {
				content: entry.snippets.join(" "),
				id,
				ownerPrincipalId: principal.principalId,
				sensitivityTag: "private",
				visibility: {
					allowedPrincipals:
						options.allowPrivateTextInGroup === true ? [principal.principalId] : [],
					kind: "private_principals",
				},
			};
		}
		if (isGroup) {
			return {
				content: entry.snippets.join(" "),
				id,
				sensitivityTag: "shared",
				visibility: { groupId: session.sessionId, kind: "public_group" },
			};
		}
		return {
			content: entry.snippets.join(" "),
			id,
			ownerPrincipalId: principal.principalId,
			sensitivityTag: entry.kind === "private" ? "private" : "shared",
			visibility: { allowedPrincipals: [principal.principalId], kind: "private_principals" },
		};
	});
	const decision = filterContextForPrincipal(principal, scoped);
	const allowedIds = new Set(decision.allowed.map((item) => item.id));
	return entries.filter((entry, idx) => allowedIds.has(`${entry.conversationId}#${idx}`));
}

export function formatAuthenticatedObservationLine(
	principal: PrincipalIdentity,
	text: string,
): string {
	return formatAuthenticatedPrincipalTurn(principal, text);
}

export async function renderCrossSessionContext(
	deps: ContextRuntimeDeps,
	database: TsukaimaDatabase,
	session: { chatKind: string; sessionId: string },
	policy: ConversationPolicy,
	speaker: RunSpeakers,
	nowMs: number,
	budget: number,
): Promise<string | undefined> {
	if (speaker.speakers.length === 0) return undefined;
	const blocks: string[] = [];
	let remaining = Math.min(budget, policy.crossSession.maxChars);
	for (const entry of speaker.speakers) {
		if (remaining <= 0) break;
		const entries = await queryCrossSession(database, {
			currentKind: session.chatKind,
			currentSessionId: session.sessionId,
			nowMs,
			policy: policy.crossSession,
			sourceAllowed: async (conversationId) => {
				const source = await deps.policyService.effectivePolicy(conversationId);
				return source.memoryEnabled && source.crossSession.enabled;
			},
			speakerUserId: entry.userId,
		});
		const principal: PrincipalIdentity = {
			groupId: session.chatKind === "group" ? session.sessionId : undefined,
			principalId: entry.userId,
			role: "member",
		};
		const aclEntries = filterCrossSessionEntriesByAcl(entries, session, principal, {
			allowPrivateTextInGroup: policy.crossSession.privateToGroup === "text",
		});
		if (aclEntries.length === 0) continue;
		const block = renderCrossSession(aclEntries, {
			formatTime: (iso) => {
				const at = Date.parse(iso);
				return Number.isFinite(at)
					? formatLocalDateTime(at, { ...timeZoneOptions(deps.timeZone), includeZone: false })
					: iso;
			},
			maxChars: remaining,
			speakerName: entry.name ?? "This person",
		});
		if (block === undefined) continue;
		blocks.push(block);
		remaining -= block.length + 1;
	}
	return blocks.length === 0 ? undefined : blocks.join("\n");
}

export async function renderQaConsistency(
	deps: ContextRuntimeDeps,
	sessionId: string,
	query: string,
	budget: number,
): Promise<string | undefined> {
	const answers = await deps.memoryService.recallAnsweredQuestions(sessionId, query);
	if (answers.length === 0) return undefined;
	const lines = [QA_HEADER];
	let used = QA_HEADER.length;
	for (const entry of answers) {
		const question = snippet(entry.question, QA_SNIPPET_LIMIT);
		const line = `- Q: ${question} A: ${snippet(entry.answer, QA_SNIPPET_LIMIT)}`;
		if (used + line.length + 1 > budget) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 1 ? lines.join("\n") : undefined;
}

export async function renderParticipationGuidance(
	database: TsukaimaDatabase,
	session: { readonly chatKind: string; readonly sessionId: string },
	policy: ConversationPolicy,
	request: TurnContextRequest,
	soft: boolean,
	decisionGated = false,
): Promise<string | undefined> {
	const notes: string[] = [];
	const nowMs = request.nowMs;
	const latestText = (request.inputs ?? [])
		.map((input) => input.text?.trim() ?? "")
		.filter((value) => value.length > 0)
		.join("\n");

	if (policy.pacing.quietUntilMs !== undefined && policy.pacing.quietUntilMs > nowMs) {
		const mins = Math.max(1, Math.ceil((policy.pacing.quietUntilMs - nowMs) / 60_000));
		notes.push(
			`Temporary quiet mode is active for ~${mins} more minute(s). Stay silent (${LURK_MARKER}) unless directly asked something substantive, and keep any reply very brief.`,
		);
	}

	if (!decisionGated && latestText.length > 0 && detectQuietFeedback(latestText).quietRequested) {
		notes.push(
			`Someone in this chat is asking you to be quieter or stop interrupting. Respect it immediately without arguing or over-apologizing: consider calling chat_settings_adjust (e.g. posture="quiet" or quietMinutes) and/or chat_context_note, then reply very briefly or output ${LURK_MARKER} to stay silent.`,
		);
	}

	if (session.chatKind === "group") {
		if (!decisionGated && latestText.length > 0 && isLowSubstanceReaction(latestText)) {
			notes.push(
				`The latest message looks like a brief reaction or acknowledgment ("${snippet(latestText, 30)}"). Do not force a follow-up if the exchange is naturally done; reply with ${LURK_MARKER}.`,
			);
		}
		const windowSize = Math.max(4, policy.social.selfRatioWindowMessages);
		const recent = await database
			.select({ direction: messages.direction })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, session.sessionId),
					ne(messages.direction, "system"),
					ne(messages.kind, "tool"),
				),
			)
			.orderBy(desc(messages.occurredAt), desc(messages.id))
			.limit(windowSize);
		if (recent.length >= 4) {
			const outbound = recent.filter((row) => row.direction === "outbound").length;
			const ratio = outbound / recent.length;
			if (ratio >= policy.social.maxSelfMessageRatio) {
				notes.push(
					`You sent ${outbound} of the last ${recent.length} messages in this group. Avoid dominating the room: stay brief or reply ${LURK_MARKER} unless directly needed.`,
				);
			}
		}
		let trailingBot = 0;
		for (const row of recent) {
			if (row.direction === "outbound") trailingBot += 1;
			else break;
		}
		if (trailingBot >= 2 && soft) {
			notes.push(
				`Your last ${trailingBot} messages here had no direct reply; prefer ${LURK_MARKER} over chiming in again.`,
			);
		}
	}

	return notes.length === 0 ? undefined : notes.join("\n");
}

export async function renderStickerHintsSection(
	deps: ContextRuntimeDeps,
	remaining: number,
): Promise<{ readonly consumedChars: number; readonly text: string | undefined }> {
	if (deps.stickerHints === undefined && deps.stickerCaptions === undefined) {
		return { consumedChars: 0, text: undefined };
	}
	try {
		let hintsPayload: StickerHintsPayload | undefined;
		if (deps.stickerHints !== undefined) {
			hintsPayload = await deps.stickerHints();
		} else if (deps.stickerCaptions !== undefined && remaining > 0) {
			const captions = await deps.stickerCaptions();
			hintsPayload = captions === undefined ? undefined : { captions };
		}
		const promptText =
			typeof hintsPayload?.prompt === "string"
				? hintsPayload.prompt.trim().slice(0, STICKER_PROMPT_MAX_CHARS)
				: "";
		let detailText: string | undefined;
		let consumedChars = 0;
		if (remaining > 0) {
			const captions = hintsPayload?.captions;
			const packs = hintsPayload?.packs;
			const cleanedCaptions = [
				...new Set(
					(captions ?? [])
						.map((caption) =>
							caption
								.replace(/[\][\r\n]+/gu, " ")
								.trim()
								.slice(0, STICKER_CAPTION_MAX_CHARS),
						)
						.filter((caption) => caption.length > 0),
				),
			].slice(0, STICKER_HINT_MAX_ITEMS);

			const packOverview =
				packs !== undefined && packs.length > 0
					? `Available sticker packs: ${packs.map((pack) => `${pack.name} (${pack.itemCount})`).join(", ")}`
					: undefined;

			const lines: string[] = [];
			if (packOverview !== undefined) lines.push(packOverview);
			if (cleanedCaptions.length > 0) {
				lines.push(STICKER_HINTS_HEADER, ...cleanedCaptions.map((caption) => `- ${caption}`));
			}
			if (lines.length > 0) {
				const text = lines.join("\n");
				if (text.length <= remaining) {
					detailText = text;
					consumedChars = text.length;
				} else if (packOverview !== undefined && packOverview.length <= remaining) {
					detailText = packOverview;
					consumedChars = packOverview.length;
				}
			}
		}
		const sectionLines = [
			...(promptText.length > 0 ? [promptText] : []),
			...(detailText === undefined ? [] : [detailText]),
		];
		return {
			consumedChars,
			text: sectionLines.length > 0 ? sectionLines.join("\n") : undefined,
		};
	} catch (error) {
		deps.logger.debug("sticker captions unavailable", { error: errorMessage(error) });
		return { consumedChars: 0, text: undefined };
	}
}

export async function checkConversationRepetitionRewrite(
	deps: ContextRuntimeDeps,
	durableConversationId: string,
	replyText: string,
): Promise<
	| {
			readonly matched: readonly string[];
			readonly reason?: "repetition" | "rhythm";
			readonly rewrite: boolean;
	  }
	| undefined
> {
	const database = deps.database();
	if (database === undefined) return undefined;
	const session = await resolveContextSession(database, durableConversationId);
	if (session === undefined || session.chatKind === "workspace") return undefined;
	const policy = await deps.policyService.effectivePolicy(session.sessionId);
	const humanization = policy.humanization;
	if (!humanization.repetitionRewriteEnabled && !humanization.rhythmVarietyEnabled) {
		return undefined;
	}
	const sessionIds = await deps.memoryService.chatSessionIds(session.sessionId);
	const replyWindow = Math.max(humanization.antiRepetitionWindow, humanization.rhythmWindow);
	const replies = await recentOutboundReplies(database, sessionIds, replyWindow);
	if (humanization.repetitionRewriteEnabled) {
		const report = detectOverusedPhrases(replies.slice(-humanization.antiRepetitionWindow), {
			threshold: humanization.antiRepetitionThreshold,
		});
		if (report.severe) {
			const check = needsRepetitionRewrite(replyText, report.phrases);
			if (check.rewrite) return { ...check, reason: "repetition" };
		}
	}
	if (humanization.rhythmVarietyEnabled) {
		const rhythm = detectRigidRhythm([...replies, replyText], {
			window: humanization.rhythmWindow,
		});
		if (rhythm.rigid) return { matched: [], reason: "rhythm", rewrite: true };
	}
	return { matched: [], rewrite: false };
}
