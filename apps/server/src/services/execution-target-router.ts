import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { AuthChain, ToolPolicyGate } from "@tsukaima/core";
import type { ProcessExecutor } from "@tsukaima/coding";

export type ExecutionTarget =
	| {
			readonly kind: "host_confined";
			readonly roots: readonly string[];
			readonly defaultCwd: string;
			readonly network: "outbound";
			readonly allowAdminManagement: true;
	  }
	| {
			readonly kind: "bwrap_sandbox";
			readonly sandboxRoot: string;
			readonly readOnlySubpaths: readonly string[];
			readonly network: "none";
			readonly allowAdminManagement: false;
	  };

export class ExecutionTargetError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "ExecutionTargetError";
		this.code = code;
	}
}

export interface ResolveExecutionTargetInput {
	readonly chain: AuthChain;
	readonly gate: ToolPolicyGate;
	readonly toolName: string;
	readonly sandboxRoot: string;
	readonly adminRoots: readonly string[];
	readonly adminDefaultCwd: string;
	readonly bwrapExecutor: ProcessExecutor;
}

/**
 * Resolves the execution target for unified `exec` and `fs_*` tools purely from the active
 * `AuthChain` principal:
 * - Untainted admin principal with `admin.host` -> `host_confined` (never raw `dataDir` DBs).
 * - Regular user (or tainted chain / non-admin) -> fail-closed `bwrap_sandbox` with read-only
 *   `inputs/` and no network. Never falls back to direct host execution.
 */
export async function resolveExecutionTarget(
	input: ResolveExecutionTargetInput,
): Promise<ExecutionTarget> {
	const { chain, gate } = input;
	const isAdminHostCapable =
		chain.principal.isAdmin === true &&
		chain.tainted !== true &&
		chain.effectiveCapabilities.has("admin.host");

	const requiredCap = isAdminHostCapable ? "admin.host" : "workspace.exec";
	const decision = await gate.evaluate({
		chain,
		toolName: input.toolName,
		args: {},
		requiredCapabilities: [requiredCap],
		requiresAdmin: isAdminHostCapable,
	});
	if (!decision.allowed) {
		throw new ExecutionTargetError(
			decision.code,
			decision.reason ?? `Execution denied (${decision.code})`,
		);
	}

	if (isAdminHostCapable) {
		return {
			kind: "host_confined",
			roots: input.adminRoots.map((root) => resolve(root)),
			defaultCwd: resolve(input.adminDefaultCwd),
			network: "outbound",
			allowAdminManagement: true,
		};
	}

	const probe = await input.bwrapExecutor.probe();
	if (!probe.available) {
		throw new ExecutionTargetError(
			"sandbox_unavailable",
			probe.reason ??
				"Bubblewrap sandbox is unavailable; refusing host fallback for non-admin principal",
		);
	}

	return {
		kind: "bwrap_sandbox",
		sandboxRoot: resolve(input.sandboxRoot),
		readOnlySubpaths: ["inputs"],
		network: "none",
		allowAdminManagement: false,
	};
}

/**
 * Validates that `candidatePath` resolves inside one of `allowedRoots` without symlink escapes,
 * and rejects writes into any configured `readOnlySubpaths` (e.g. `inputs/`).
 */
export async function assertConfinedTargetPath(
	candidatePath: string,
	allowedRoots: readonly string[],
	options: {
		readonly baseCwd: string;
		readonly write?: boolean | undefined;
		readonly readOnlySubpaths?: readonly string[] | undefined;
	},
): Promise<string> {
	if (candidatePath.includes("\0")) {
		throw new ExecutionTargetError("invalid_path", "Path contains a null byte");
	}
	const absoluteCandidate = isAbsolute(candidatePath)
		? resolve(candidatePath)
		: resolve(options.baseCwd, candidatePath);

	for (const root of allowedRoots) {
		const realRoot = await realpath(root).catch(() => resolve(root));
		const relFromRoot = relative(realRoot, absoluteCandidate);
		if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
			continue;
		}
		// Walk upward until an existing ancestor is found to verify no symlink escapes `realRoot`
		let probe = absoluteCandidate;
		let escaped = false;
		while (true) {
			try {
				const resolvedProbe = await realpath(probe);
				const probeRel = relative(realRoot, resolvedProbe);
				if (probeRel.startsWith("..") || isAbsolute(probeRel)) {
					escaped = true;
				}
				break;
			} catch {
				if (probe === realRoot) break;
				const parent = dirname(probe);
				if (parent === probe) break;
				probe = parent;
			}
		}
		if (escaped) {
			throw new ExecutionTargetError(
				"path_escape_denied",
				`Path "${candidatePath}" resolves outside allowed roots`,
			);
		}
		if (options.write === true && options.readOnlySubpaths !== undefined) {
			const normalizedRel = relFromRoot.replaceAll("\\", "/");
			for (const ro of options.readOnlySubpaths) {
				const cleanRo = ro.replace(/^\/+|\/+$/gu, "");
				if (normalizedRel === cleanRo || normalizedRel.startsWith(`${cleanRo}/`)) {
					throw new ExecutionTargetError(
						"readonly_path_denied",
						`Path "${candidatePath}" is inside read-only mount "${cleanRo}"`,
					);
				}
			}
		}
		return absoluteCandidate;
	}

	throw new ExecutionTargetError(
		"path_outside_roots",
		`Path "${candidatePath}" is outside allowed execution roots`,
	);
}
