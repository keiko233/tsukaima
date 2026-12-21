import type {
	MemoryVfsGrepMatch,
	MemoryVfsPatchInput,
	MemoryVfsTreeEntry,
} from "@tsukaima/contracts";
import { L0ManifestCache } from "../../context/l0-manifest-cache.ts";
import type { MemoryRow, MemoryRuntimeContext } from "../types.ts";
import {
	chatOwnerIdForSession,
	formatVfsTreeText,
	grepVfsDocuments,
	listVfsTree,
	readVfsDocument,
	resolveSessionMounts,
	type MemoryVfsReadOutput,
	type ResolvedVfsSessionMounts,
	type SessionMountOptions,
} from "./mounts-and-search.ts";
import {
	patchVfsDocument,
	syncVfsFromLegacyMemory,
	type MemoryVfsBitemporalOptions,
	type MemoryVfsPatchOutput,
} from "./patch-and-sync.ts";

export {
	formatVfsTreeText,
	type MemoryVfsPatchOutput,
	type MemoryVfsReadOutput,
	type ResolvedVfsSessionMounts,
};

export class ScopedMemoryVfsService {
	readonly #ctx: MemoryRuntimeContext;
	readonly #l0Cache = new L0ManifestCache<readonly MemoryVfsTreeEntry[]>();

	constructor(ctx: MemoryRuntimeContext) {
		this.#ctx = ctx;
	}

	get l0ManifestCache(): L0ManifestCache<readonly MemoryVfsTreeEntry[]> {
		return this.#l0Cache;
	}

	async chatOwnerIdForSession(session: {
		readonly chatObjectId: string | null;
		readonly id: string;
		readonly kind: string;
	}): Promise<string> {
		return chatOwnerIdForSession(this.#ctx, session);
	}

	async resolveSessionMounts(
		sessionId: string,
		options?: SessionMountOptions,
	): Promise<ResolvedVfsSessionMounts> {
		return resolveSessionMounts(this.#ctx, sessionId, options);
	}

	async tree(input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly includePending?: boolean | undefined;
		readonly limit?: number | undefined;
		readonly pathPrefix?: string | undefined;
		readonly sessionId: string;
	}): Promise<MemoryVfsTreeEntry[]> {
		const cacheable =
			input.includePending !== true &&
			(input.pathPrefix === undefined || input.pathPrefix === "/") &&
			input.callerIsAdmin !== true &&
			(input.limit ?? 60) === 16;
		if (cacheable) {
			const hit = this.#l0Cache.get("session", input.sessionId);
			if (hit !== undefined) return [...hit];
		}
		const observedRev = this.#l0Cache.currentRevision("session", input.sessionId);
		const entries = await listVfsTree(this.#ctx, input);
		if (cacheable) {
			this.#l0Cache.set("session", input.sessionId, entries, observedRev);
		}
		return entries;
	}

	async read(input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly endLine?: number | undefined;
		readonly maxLines?: number | undefined;
		readonly path: string;
		readonly section?: string | undefined;
		readonly sessionId: string;
		readonly startLine?: number | undefined;
	}): Promise<MemoryVfsReadOutput> {
		return readVfsDocument(this.#ctx, input);
	}

	async grep(input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly limit?: number | undefined;
		readonly pathPrefix?: string | undefined;
		readonly query: string;
		readonly sessionId: string;
	}): Promise<MemoryVfsGrepMatch[]> {
		return grepVfsDocuments(this.#ctx, input);
	}

	async patch(
		input: MemoryVfsPatchInput & MemoryVfsBitemporalOptions,
	): Promise<MemoryVfsPatchOutput> {
		const out = await patchVfsDocument(this.#ctx, input);
		this.#l0Cache.clear();
		return out;
	}

	async syncFromLegacyMemory(row: MemoryRow): Promise<void> {
		await syncVfsFromLegacyMemory(this.#ctx, row);
		this.#l0Cache.clear();
	}
}
