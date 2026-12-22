import type { AuthChain } from "@tsukaima/core";
import type { DirectEpisodeInput, MemoryService } from "../memory-service.ts";
import {
	REALTIME_DEFAULT_SYSTEM_INSTRUCTION,
	REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION,
	type RealtimeSessionPromptContext,
	type RealtimeSessionPromptInput,
} from "./realtime-session-core.ts";

export const MAX_REALTIME_MEMORY_SNAPSHOT_CHARS = 1_500;
const MAX_SNAPSHOT_ITEM_CHARS = 160;
const SNAPSHOT_TAG = "memory-snapshot";

export interface RealtimeMemorySnapshotEntry {
	readonly kind: string;
	readonly ownerId: string;
	readonly pinned?: boolean | undefined;
	readonly scope: "global" | "persona" | "user" | "conversation" | "project";
	readonly summary: string;
	readonly vfsPath?: string | undefined;
	readonly visibility?: string | undefined;
}

export interface BuildRealtimeMemorySnapshotInput {
	readonly authChain: AuthChain;
	readonly entries: readonly RealtimeMemorySnapshotEntry[];
	readonly maxChars?: number | undefined;
	readonly memoryEnabled?: boolean | undefined;
	readonly sharedMemoryEnabled?: boolean | undefined;
}

export interface RealtimeTranscriptTurn {
	readonly occurredAt?: string | undefined;
	readonly role: "user" | "assistant" | "tool";
	readonly text: string;
	readonly toolName?: string | null | undefined;
}

function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function sanitizeXmlLine(value: string): string {
	const singleLine = value.replace(/\s+/gu, " ").trim().slice(0, MAX_SNAPSHOT_ITEM_CHARS);
	const escapedClose = singleLine.replace(
		new RegExp(`<\\s*/\\s*${SNAPSHOT_TAG}\\s*>`, "giu"),
		`</${SNAPSHOT_TAG}-escaped>`,
	);
	return escapedClose.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Pure, synchronous, zero-LLM scope-frozen L0 `<memory-snapshot>` builder (`<= 1,500` chars).
 * Strictly enforces `AuthChain` capability grants (`memory.read`), group-chat user-memory
 * exclusion, principal-owner matching, and `sharedMemoryEnabled` visibility rules.
 */
export function buildRealtimeMemorySnapshot(
	input: BuildRealtimeMemorySnapshotInput,
): string | undefined {
	if (input.memoryEnabled === false) return undefined;
	if (
		input.authChain.deniedCapabilities.has("memory.read") ||
		!input.authChain.effectiveCapabilities.has("memory.read")
	) {
		return undefined;
	}
	const maxChars = Math.min(
		MAX_REALTIME_MEMORY_SNAPSHOT_CHARS,
		Math.max(160, Math.trunc(input.maxChars ?? MAX_REALTIME_MEMORY_SNAPSHOT_CHARS)),
	);
	const chatKind = input.authChain.principal.chatKind ?? "webui";
	const principalId = input.authChain.principal.id;
	const allowUserScope =
		chatKind !== "group" && principalId !== null && principalId.trim().length > 0;

	const filtered = input.entries.filter((entry) => {
		if (input.sharedMemoryEnabled === false && entry.visibility === "shared") {
			return false;
		}
		if (entry.scope === "user") {
			return allowUserScope && entry.ownerId === principalId;
		}
		if (entry.scope === "project") {
			return input.authChain.principal.isAdmin === true && chatKind !== "group";
		}
		return true;
	});

	if (filtered.length === 0) return undefined;

	const openTag = `<${SNAPSHOT_TAG} scope="frozen" untrusted="true" principal-chat-kind="${escapeXmlAttr(chatKind)}">`;
	const closeTag = `</${SNAPSHOT_TAG}>`;
	const envelopeCost = openTag.length + closeTag.length + 2;
	if (envelopeCost >= maxChars) return undefined;

	const bodyLines: string[] = [];
	let used = envelopeCost;
	for (const entry of filtered) {
		const cleanSummary = sanitizeXmlLine(entry.summary);
		if (cleanSummary.length === 0) continue;
		const pathHint =
			entry.vfsPath === undefined ? "" : ` path="${escapeXmlAttr(entry.vfsPath.slice(0, 64))}"`;
		const line = `<entry scope="${escapeXmlAttr(entry.scope)}" kind="${escapeXmlAttr(entry.kind)}"${pathHint}>${cleanSummary}</entry>`;
		if (used + line.length + 1 > maxChars) break;
		bodyLines.push(line);
		used += line.length + 1;
	}

	if (bodyLines.length === 0) return undefined;
	return `${openTag}\n${bodyLines.join("\n")}\n${closeTag}`;
}

export async function resolveRealtimePromptWithSnapshot(input: {
	readonly authChain?: AuthChain | undefined;
	readonly memory: () => MemoryService | undefined;
	readonly promptInput: RealtimeSessionPromptInput;
}): Promise<RealtimeSessionPromptContext> {
	const baseInstruction =
		input.promptInput.targetId === null
			? REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION
			: REALTIME_DEFAULT_SYSTEM_INSTRUCTION;
	const authChain = input.authChain;
	const memory = input.memory();
	if (authChain === undefined || memory === undefined) {
		return { baseInstruction };
	}

	try {
		const session = await memory.sessionByDurableId(input.promptInput.conversationId);
		if (session === undefined || session.kind === "workspace") {
			return { baseInstruction };
		}
		const policy = await memory.policyForConversation(session.id);
		if (policy?.memoryEnabled === false) {
			return { baseInstruction };
		}
		const tree = await memory.vfs.tree({
			callerIsAdmin: authChain.principal.isAdmin,
			limit: 16,
			sessionId: session.id,
		});
		const entries: RealtimeMemorySnapshotEntry[] = tree.slice(0, 10).map((doc) => {
			const parts = doc.mountPath.replace(/^\/+/, "").split("/");
			const ownerId =
				doc.scope === "user" || doc.scope === "project" ? (parts[1] ?? "_") : session.id;
			return {
				kind: doc.kind,
				ownerId,
				pinned: doc.pinned,
				scope: doc.scope,
				summary: doc.summary,
				vfsPath: doc.mountPath,
				visibility:
					doc.scope === "global" || doc.scope === "persona" || doc.scope === "user"
						? "shared"
						: "private",
			};
		});
		const memorySnapshotXml = buildRealtimeMemorySnapshot({
			authChain,
			entries,
			memoryEnabled: Boolean(policy?.memoryEnabled ?? true),
			sharedMemoryEnabled: policy?.sharedMemoryEnabled !== false,
		});
		return {
			baseInstruction,
			...(memorySnapshotXml === undefined ? {} : { memorySnapshotXml }),
		};
	} catch {
		return { baseInstruction };
	}
}

export async function archiveRealtimeTranscript(input: {
	readonly conversationId: string;
	readonly memory: MemoryService | undefined;
	readonly realtimeSessionId: string;
	readonly turns: readonly RealtimeTranscriptTurn[];
}): Promise<number> {
	if (input.memory === undefined || input.turns.length === 0) return 0;
	const session = await input.memory.sessionByDurableId(input.conversationId);
	const resolvedConvId = session?.id ?? input.conversationId;
	const items: DirectEpisodeInput[] = [];
	for (const [idx, turn] of input.turns.entries()) {
		const trimmed = turn.text.trim();
		if (trimmed.length === 0) continue;
		items.push({
			contentText: `[${turn.toolName ? `tool:${turn.toolName}` : turn.role}] ${trimmed}`,
			conversationId: resolvedConvId,
			harnessLogId: `realtime:${input.realtimeSessionId}`,
			metadata: { realtimeSessionId: input.realtimeSessionId },
			...(turn.occurredAt === undefined ? {} : { occurredAt: turn.occurredAt }),
			roleSummary: turn.toolName ? `tool:${turn.toolName}` : turn.role,
			seqEnd: idx + 1,
			seqStart: idx + 1,
			surface: "realtime",
			toolName: turn.toolName ?? null,
		});
	}
	if (items.length === 0) return 0;
	const archived = await input.memory.archiveEpisodes(items);
	return archived.length;
}
