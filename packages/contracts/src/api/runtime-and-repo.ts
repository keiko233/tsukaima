import { z } from "zod";

export const restartModeSchema = z.enum(["restart", "update"]);
export type RestartMode = z.infer<typeof restartModeSchema>;

export const restartStatusSchema = z.object({
	createdAt: z.string(),
	executeAt: z.string(),
	id: z.string(),
	mode: restartModeSchema,
	reason: z.string(),
	requestedBy: z.string(),
	status: z.enum(["scheduled", "cancelled", "executing", "completed", "failed"]),
});
export type RestartStatus = z.infer<typeof restartStatusSchema>;

/**
 * `fast_forward` and `workspace` upgrade the git checkout inside the container. `image` is the
 * upstream-only mode: the server never touches the checkout, it hands a target version to the
 * external updater, which pulls the published image.
 */
export const upgradeModeSchema = z.enum(["fast_forward", "workspace", "image"]);
export type UpgradeMode = z.infer<typeof upgradeModeSchema>;

export const upgradeRecordStatusSchema = z.enum([
	"running",
	"ready",
	"merging",
	"restarting",
	"completed",
	"failed",
	"cancelled",
]);
export type UpgradeRecordStatus = z.infer<typeof upgradeRecordStatusSchema>;

export const upgradeCheckStatusSchema = z.enum([
	"up_to_date",
	"available",
	"diverged",
	"unavailable",
]);
export type UpgradeCheckStatus = z.infer<typeof upgradeCheckStatusSchema>;

/**
 * A read-only comparison between the running checkout and its configured upstream.
 * `ahead` is the number of local commits the upstream does not contain; `behind` is the
 * number of upstream commits missing locally. A clean checkout with no local commits can
 * fast-forward directly; local commits require a governed workspace upgrade.
 */
export const upgradeCheckSchema = z.object({
	ahead: z.number().int().nonnegative(),
	behind: z.number().int().nonnegative(),
	branch: z.string(),
	canUpgrade: z.boolean(),
	currentCommit: z.string(),
	currentVersion: z.string(),
	dirty: z.boolean(),
	mode: z.union([upgradeModeSchema, z.literal("none")]),
	reason: z.string().optional(),
	remote: z.string(),
	status: upgradeCheckStatusSchema,
	upstreamCommit: z.string(),
	upstreamRef: z.string(),
	upstreamVersion: z.string(),
});
export type UpgradeCheck = z.infer<typeof upgradeCheckSchema>;

export const upgradeRecordSchema = z.object({
	ahead: z.number().int().nonnegative(),
	autoFinalize: z.boolean(),
	behind: z.number().int().nonnegative(),
	branch: z.string(),
	completedAt: z.string().nullable(),
	createdAt: z.string(),
	currentCommit: z.string(),
	currentVersion: z.string(),
	error: z.string().nullable(),
	id: z.string(),
	mode: upgradeModeSchema,
	remote: z.string(),
	restartId: z.string().nullable(),
	status: upgradeRecordStatusSchema,
	targetCommit: z.string(),
	targetVersion: z.string(),
	taskId: z.string().nullable(),
	updatedAt: z.string(),
	upstreamRef: z.string(),
	workspaceSessionId: z.string().nullable(),
	worktreePath: z.string().nullable(),
});
export type UpgradeRecord = z.infer<typeof upgradeRecordSchema>;

export const upgradeStartOutputSchema = z.object({
	upgrade: upgradeRecordSchema,
	workspace: z
		.object({
			sessionId: z.string(),
			taskId: z.string(),
		})
		.nullable(),
});
export type UpgradeStartOutput = z.infer<typeof upgradeStartOutputSchema>;

export const upgradeFinalizeOutputSchema = z.object({
	restart: restartStatusSchema,
	upgrade: upgradeRecordSchema,
});
export type UpgradeFinalizeOutput = z.infer<typeof upgradeFinalizeOutputSchema>;

/**
 * The running checkout as git sees it. Everything here is read-only and local: `pushed` reflects
 * whether the branch's remote-tracking ref already contains HEAD, so a stale fetch can report
 * `pushed: true` for a commit the remote has not received yet.
 */
export const repositoryStatusSchema = z.object({
	branch: z.string().nullable(),
	dirty: z.object({
		conflicted: z.number().int().nonnegative(),
		modified: z.number().int().nonnegative(),
		staged: z.number().int().nonnegative(),
		untracked: z.number().int().nonnegative(),
	}),
	head: z.object({
		authoredAt: z.string(),
		commit: z.string(),
		subject: z.string(),
	}),
	pushed: z.boolean(),
	remotes: z.array(
		z.object({
			fetchUrl: z.string(),
			name: z.string(),
			pushUrl: z.string(),
		}),
	),
	tags: z.array(z.object({ commit: z.string(), name: z.string() })),
	upstream: z
		.object({
			ahead: z.number().int().nonnegative(),
			behind: z.number().int().nonnegative(),
			ref: z.string(),
			remote: z.string(),
		})
		.nullable(),
	version: z.string(),
	worktrees: z.array(
		z.object({
			branch: z.string().nullable(),
			head: z.string(),
			locked: z.boolean(),
			path: z.string(),
		}),
	),
});
export type RepositoryStatus = z.infer<typeof repositoryStatusSchema>;

export const repositoryRemoteInputSchema = z.object({
	remote: z.string().min(1).max(64).optional(),
});

export const repositoryPushInputSchema = z.object({
	branch: z.string().min(1).max(255).optional(),
	/** The caller must repeat the intent; the server never pushes on a bare button press. */
	confirm: z.literal(true),
	remote: z.string().min(1).max(64).optional(),
});

/** Identity for commits and merge commits the server creates. */
export const gitIdentitySchema = z.object({
	/** A general email pattern: internal identities such as `bot@localhost` must round-trip. */
	email: z
		.string()
		.regex(/^[\w.+-]+@[\w.-]+$/u)
		.max(254),
	name: z.string().min(1).max(120),
});
export type GitIdentity = z.infer<typeof gitIdentitySchema>;

/**
 * Authentication state owned by the runtime `gh` CLI. The token itself is never returned; the
 * server asks `gh auth token` only when one call needs it.
 */
export const githubStatusSchema = z.object({
	/** False when the runtime image does not contain `gh`. */
	available: z.boolean(),
	configured: z.boolean(),
	error: z.string().nullable(),
	gitProtocol: z.string().nullable(),
	host: z.string(),
	login: z.string().nullable(),
	scopes: z.array(z.string()),
});
export type GitHubStatus = z.infer<typeof githubStatusSchema>;

export const githubPullRequestSchema = z.object({
	base: z.string(),
	checks: z.enum(["pending", "success", "failure", "none"]),
	draft: z.boolean(),
	head: z.string(),
	mergeable: z.enum(["clean", "dirty", "unknown"]),
	number: z.number().int().positive(),
	state: z.enum(["open", "closed", "merged"]),
	title: z.string(),
	url: z.string(),
});
export type GitHubPullRequest = z.infer<typeof githubPullRequestSchema>;

export const githubIssueSchema = z.object({
	labels: z.array(z.string()),
	number: z.number().int().positive(),
	title: z.string(),
	url: z.string(),
});
export type GitHubIssue = z.infer<typeof githubIssueSchema>;

export const githubRunSchema = z.object({
	conclusion: z.string().nullable(),
	createdAt: z.string(),
	headSha: z.string(),
	id: z.number().int().positive(),
	name: z.string(),
	status: z.string(),
	url: z.string(),
});
export type GitHubRun = z.infer<typeof githubRunSchema>;

/** `sha` defaults to the local HEAD, resolved by the caller that already knows the checkout. */
export const githubRunsInputSchema = z.object({ sha: z.string().min(1).optional() });

export const githubLoginStartSchema = z.object({
	expiresAt: z.string(),
	userCode: z.string().min(1),
	verificationUri: z.string().url(),
});
export type GitHubLoginStart = z.infer<typeof githubLoginStartSchema>;

export const githubLoginPollSchema = z.object({
	login: z.string().optional(),
	message: z.string().optional(),
	status: z.enum(["authorized", "expired", "failed", "idle", "pending"]),
});
export type GitHubLoginPoll = z.infer<typeof githubLoginPollSchema>;
