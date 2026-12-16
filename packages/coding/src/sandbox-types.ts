export interface CommandResult {
	readonly args: readonly string[];
	/** True when an abort signal stopped the command; the process tree was killed. */
	readonly cancelled?: boolean;
	readonly command: string;
	readonly durationMs: number;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly stderr: string;
	readonly stderrTruncated: boolean;
	readonly stdout: string;
	readonly stdoutTruncated: boolean;
	readonly timedOut: boolean;
}

export interface TaskSnapshotManifest {
	readonly bytes: number;
	readonly checksum: string;
	readonly dependencyLinks: number;
	readonly directories: number;
	readonly files: number;
	/** Sockets, devices, pipes, and symlinks that could leave the task tree; never copied. */
	readonly skippedEntries: number;
	readonly symlinks: number;
	/** Dependency entries that could not be mapped into the snapshot or the install mount. */
	readonly unresolvedDependencies: number;
}

/** One explicit host path bound into the sandbox. */
export interface SandboxMount {
	readonly directory: boolean;
	readonly path: string;
}

export interface SandboxExecInput {
	readonly args: readonly string[];
	readonly command: string;
	/** Absolute path that becomes the sandbox working directory. */
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string>>;
	/**
	 * Network posture. `none` (default) keeps the command fully offline; `outbound` allows
	 * outgoing connections. The bubblewrap executor then retains the network namespace and
	 * mounts DNS resolution read-only; the host executor shares the container network anyway.
	 */
	readonly network?: "none" | "outbound";
	readonly maxOutputBytes: number;
	readonly timeoutMs: number;
	/** Optional committed-source export, mounted read-only at {@link ANALYSIS_MOUNT}. */
	readonly analysisPath?: string;
	/** Export the committed tree and mount it at {@link ANALYSIS_MOUNT}. */
	readonly exportAnalysis?: boolean;
	/**
	 * Commit-ish exported by {@link exportAnalysis}; defaults to `HEAD`. A patch task passes its
	 * base revision so read-only inspection sees the task's base before any checkout exists.
	 */
	readonly analysisRevision?: string;
	/**
	 * Export a working tree (a task worktree, including its uncommitted edits) read-only at
	 * {@link ANALYSIS_MOUNT}. Unlike {@link exportAnalysis} this never reads the live repository.
	 */
	readonly analysisTree?: string;
	/** Writable working trees are the only host location the sandbox may modify. */
	readonly writable: boolean;
	/** Aborting terminates the command and every process it started. */
	readonly signal?: AbortSignal;
	/**
	 * Run inside a disposable copy of the task worktree at `cwd`. The copy is writable, its
	 * writes are discarded after the command, and the live worktree is never mounted. Only the
	 * isolated backend supports this; the host backend refuses it.
	 */
	readonly snapshot?: boolean;
}

export type SandboxExecResult = CommandResult & {
	/** Provenance of the snapshot the command ran against; present only for snapshot runs. */
	readonly snapshot?: TaskSnapshotManifest;
};

export interface SandboxExecutor {
	readonly id: string;
	/**
	 * True only when commands run in OS namespaces that expose the host solely through the
	 * explicit mounts the executor builds. Workspace exec and check targets require it.
	 */
	readonly isolated: boolean;
	exec(input: SandboxExecInput): Promise<SandboxExecResult>;
}

export type SandboxProvider = () => Promise<SandboxExecutor>;
