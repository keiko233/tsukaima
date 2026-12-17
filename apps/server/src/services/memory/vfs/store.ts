import type {
	MemoryVfsGrepMatch,
	MemoryVfsPatchInput,
	MemoryVfsTreeEntry,
} from "@tsukaima/contracts";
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

	constructor(ctx: MemoryRuntimeContext) {
		this.#ctx = ctx;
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
		return listVfsTree(this.#ctx, input);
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
		input: MemoryVfsPatchInput & {
			readonly actorId?: string | undefined;
			readonly actorKind?: "agent" | "user" | "migration" | "system" | "task" | undefined;
			readonly sessionId: string;
		},
	): Promise<MemoryVfsPatchOutput> {
		return patchVfsDocument(this.#ctx, input);
	}

	async syncFromLegacyMemory(row: MemoryRow): Promise<void> {
		await syncVfsFromLegacyMemory(this.#ctx, row);
	}
}
