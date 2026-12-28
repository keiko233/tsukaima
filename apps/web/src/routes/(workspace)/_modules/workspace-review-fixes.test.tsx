import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "@tsukaima/ui";
import type { WorkspaceProposalRecord, WorkspaceProposalSummary } from "@tsukaima/contracts";
import { parseUnifiedDiff } from "@/lib/workspace-diff";

const reviewCalls: Array<Record<string, unknown>> = [];
const mergeCalls: Array<Record<string, unknown>> = [];
const gitCalls: Array<Record<string, unknown>> = [];
const abortCalls: Array<{ sessionId: string }> = [];
const toastLog: Array<{ kind: string; title: string; description?: string }> = [];
let reviewBehavior: (input: Record<string, unknown>) => Promise<WorkspaceProposalRecord> = async (
	input,
) => ({
	changedFiles: ["src/app.ts"],
	createdAtMs: 1,
	diffChecksum: "chk-1",
	id: String(input.proposalId),
	requiresRestart: false,
	sessionId: "ws-1",
	sourceRevision: "rev-1",
	status: "approved",
	taskId: "task-1",
	title: "Test proposal",
	updatedAtMs: 2,
});
let mergeBehavior: (input: Record<string, unknown>) => Promise<unknown> = async () => ({
	baseBranch: "main",
	mergedCommit: "abc123",
	proposal: {
		changedFiles: ["src/app.ts"],
		createdAtMs: 1,
		diffChecksum: "chk-1",
		id: "prop-1",
		requiresRestart: false,
		sessionId: "ws-1",
		sourceRevision: "rev-1",
		status: "deployed",
		taskId: "task-1",
		title: "Test proposal",
		updatedAtMs: 3,
	},
});
let abortBehavior: (input: {
	sessionId: string;
}) => Promise<{ cancelledPendingOutput: boolean }> = async () => ({
	cancelledPendingOutput: false,
});

// Spread the real module: a partial mock breaks every other router import that shares it.
const actualRouter = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({ children, to }: { children?: unknown; to?: string }) => (
		<a href={to ?? "#"}>{children as never}</a>
	),
}));

mock.module("@/lib/use-event-stream", () => ({
	useEventStream: () => {},
	useConnection: () => ({
		connected: true,
		disconnected: false,
		lastEventAt: null,
		retry: () => {},
	}),
}));

mock.module("@/lib/use-harness-session", () => ({
	useHarnessSession: () => ({ liveTurn: undefined }),
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
	useToast: () => ({
		dismiss: () => {},
		error: (title: string, opts?: { description?: string }) => {
			toastLog.push({ description: opts?.description, kind: "error", title });
			return "id";
		},
		info: (title: string) => {
			toastLog.push({ kind: "info", title });
			return "id";
		},
		loading: () => "id",
		show: () => "id",
		success: (title: string) => {
			toastLog.push({ kind: "success", title });
			return "id";
		},
		update: () => {},
	}),
	useOptionalToast: () => undefined,
}));

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				if (prop === "workspace_proposals_merge_body") {
					return `Merge ${params?.count} changed files into ${params?.branch}`;
				}
				if (prop === "workspace_proposals_reason_code") return `Reason code: ${params?.code}`;
				if (prop === "workspace_proposals_merge_confirm") return "Approve and merge";
				if (prop === "workspace_proposals_merge_confirm_approved") return "Merge proposal";
				if (prop === "workspace_merge_no_target_branch") return "No target branch available";
				if (prop === "workspace_proposal_changed_reload") return "Proposal changed; review again";
				if (prop === "workspace_merge_files_label") return "Files to merge";
				if (prop === "workspace_merge_disabled_running") {
					return "Wait for the current run to finish before approving or merging.";
				}
				if (prop === "workspace_review_tab_diff") return "Diff";
				if (prop === "workspace_review_tab_code") return "Code";
				if (prop === "command_abort_done") return "Run aborted";
				if (prop === "command_abort_done_cancelled") return "Run aborted and cancelled";
				if (prop === "command_abort_failed") return "Abort failed";
				if (prop === "cancel") return "Cancel";
				return String(prop);
			},
		},
	),
}));

mock.module("@/lib/api", () => ({
	client: {
		admin: {
			sessions: {
				abort: async (input: { sessionId: string }) => {
					abortCalls.push(input);
					return abortBehavior(input);
				},
				send: async () => {
					throw new Error("unexpected send");
				},
			},
			workspace: {
				get: async () => ({
					proposals: [
						{
							changedFiles: ["src/app.ts"],
							diffChecksum: "chk-1",
							id: "prop-1",
							requiresRestart: false,
							sourceRevision: "rev-1",
							status: "approved",
							title: "Test proposal",
						},
					],
				}),
				proposals: {
					review: async (input: Record<string, unknown>) => {
						reviewCalls.push(input);
						return reviewBehavior(input);
					},
					merge: async (input: Record<string, unknown>) => {
						mergeCalls.push(input);
						return mergeBehavior(input);
					},
				},
			},
		},
	},
	orpc: {
		admin: {
			chats: { key: () => ["chats"] },
			sessions: {
				contextStats: {
					key: ({ input }: { input: { sessionId: string } }) => ["ctx", input.sessionId],
				},
				get: {
					queryOptions: ({ input }: { input: { sessionId: string } }) => ({
						queryKey: ["session", input.sessionId],
						queryFn: async () => ({ id: input.sessionId }),
					}),
				},
				key: () => ["sessions"],
				messages: {
					key: ({ input }: { input: { sessionId: string } }) => ["msgs", input.sessionId],
				},
			},
			workspace: {
				git: {
					queryOptions: ({ input }: { input: Record<string, unknown> }) => ({
						queryKey: ["git", input],
						queryFn: async () => {
							gitCalls.push(input);
							return {
								diffChecksum: "chk-screen",
								file: {
									code: "export const v = 2;\n",
									diff: "diff --git a/src/app.ts b/src/app.ts\nindex 1..2 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;\n",
									truncated: false,
								},
								files: [{ path: "src/app.ts", status: "M" }],
								proposalId: input.proposalId,
								sourceRevision: "rev-screen",
								targetBranch: "release/v1",
								truncated: false,
							};
						},
					}),
				},
				key: () => ["workspace"],
			},
		},
	},
}));

mock.module("@tanstack/ai-react", () => ({
	useChat: () => ({
		error: undefined,
		hasOlderMessages: false,
		isHydrating: false,
		isLoading: false,
		loadOlderMessages: async () => {},
		messages: [],
		reload: async () => {},
		sendMessage: async () => {},
		sessionGenerating: false,
		stop: () => {},
	}),
}));

const { ApproveMergeProposalDialog } = await import("./workspace-proposal-dialog");
const { WorkspaceChangesFileList } = await import("./workspace-changes-file-list");
const { WorkspaceChangesReview } = await import("./workspace-changes-review");
const { WorkspaceDiffViewer } = await import("./workspace-diff-viewer");
const { useSessionTranscript } =
	await import("../../(messaging)/_modules/transcript/use-session-transcript");

const matchMediaStub = () => ({
	addEventListener: () => {},
	matches: false,
	removeEventListener: () => {},
});

async function withJsdom(run: (win: Window & typeof globalThis) => Promise<void>) {
	// @ts-expect-error jsdom ships no type declarations
	const { JSDOM } = (await import("jsdom")) as unknown as {
		JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
	};
	const { window: win } = new JSDOM("<!doctype html><body></body>", {
		url: "http://127.0.0.1:7420/",
	});
	const prev = new Map<string, PropertyDescriptor | undefined>();
	const setGlobal = (key: string, value: unknown) => {
		if (!prev.has(key)) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	};
	setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	setGlobal("window", win);
	setGlobal("document", win.document);
	setGlobal("localStorage", win.localStorage);
	setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
	setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
		setTimeout(() => cb(Date.now()), 0),
	);
	setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	Object.defineProperty(win, "matchMedia", { configurable: true, value: matchMediaStub });
	setGlobal("matchMedia", matchMediaStub);
	setGlobal(
		"ResizeObserver",
		class {
			disconnect() {}
			observe() {}
			unobserve() {}
		},
	);
	for (const key of Object.getOwnPropertyNames(win).filter(
		(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
	)) {
		setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
	}
	reviewCalls.length = 0;
	mergeCalls.length = 0;
	gitCalls.length = 0;
	abortCalls.length = 0;
	toastLog.length = 0;
	try {
		await run(win);
	} finally {
		for (const [key, desc] of prev.entries()) {
			if (desc === undefined) Reflect.deleteProperty(globalThis, key);
			else Object.defineProperty(globalThis, key, desc);
		}
		win.close();
	}
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 15));
	});
}

const sampleProposal: WorkspaceProposalSummary = {
	changedFiles: ["src/app.ts"],
	diffChecksum: "chk-1",
	id: "prop-1",
	requiresRestart: false,
	sourceRevision: "rev-1",
	status: "pending_approval",
	title: "Test proposal",
};

describe("workspace review fixes (B3, B5, W1, W2, W5, W6)", () => {
	test("B3 (P-WS-20): stop calls admin.sessions.abort and reports outcome", async () => {
		await withJsdom(async (win) => {
			abortBehavior = async () => ({ cancelledPendingOutput: true });
			let stopFn!: () => Promise<void>;
			function Harness() {
				const tr = useSessionTranscript("ws-abort");
				stopFn = tr.stop;
				return null;
			}
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<Harness />
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await act(async () => {
				await stopFn();
			});
			expect(abortCalls).toEqual([{ sessionId: "ws-abort" }]);
			expect(toastLog.some((t) => t.title === "Run aborted and cancelled")).toBe(true);
			await act(async () => root.unmount());
		});
	});

	test("W1 & B5: retry after merge failure skips approve and sends expected checksum/revision", async () => {
		await withJsdom(async (win) => {
			let mergeAttempt = 0;
			reviewBehavior = async (input) => ({
				changedFiles: ["src/app.ts"],
				createdAtMs: 1,
				diffChecksum: String(input.expectedDiffChecksum ?? "chk-1"),
				id: String(input.proposalId),
				requiresRestart: false,
				sessionId: "ws-1",
				sourceRevision: String(input.expectedSourceRevision ?? "rev-1"),
				status: "approved",
				taskId: "task-1",
				title: "Test proposal",
				updatedAtMs: 2,
			});
			mergeBehavior = async () => {
				mergeAttempt += 1;
				if (mergeAttempt === 1) {
					throw Object.assign(new Error("busy"), { data: { reasonCode: "working_tree_dirty" } });
				}
				return { baseBranch: "release/v1", mergedCommit: "def", proposal: {} };
			};
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<ApproveMergeProposalDialog
								onClose={() => {}}
								request={{
									expectedDiffChecksum: "chk-screen",
									expectedSourceRevision: "rev-screen",
									proposal: sampleProposal,
									targetBranch: "release/v1",
								}}
								sessionId="ws-1"
								targetBranch="release/v1"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await flush();
			expect(win.document.body.textContent).toContain("release/v1");
			expect(win.document.body.textContent).toContain("src/app.ts");
			const btn1 = Array.from(win.document.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Approve and merge"),
			);
			await act(async () => btn1?.click());
			await flush();
			expect(reviewCalls).toEqual([
				{
					decision: "approve",
					expectedDiffChecksum: "chk-screen",
					expectedSourceRevision: "rev-screen",
					proposalId: "prop-1",
				},
			]);
			expect(mergeCalls).toHaveLength(1);
			// W1: retry sees approved state and calls ONLY merge.
			const btn2 = Array.from(win.document.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Merge proposal"),
			);
			await act(async () => btn2?.click());
			await flush();
			expect(reviewCalls).toHaveLength(1);
			expect(mergeCalls).toHaveLength(2);
			await act(async () => root.unmount());
		});
	});

	test("B5 & W5: mismatch disables confirm without auto-retry; null targetBranch blocks merge", async () => {
		await withJsdom(async (win) => {
			mergeBehavior = async () => {
				throw Object.assign(new Error("changed"), {
					data: { reasonCode: "proposal_checksum_mismatch" },
				});
			};
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<ApproveMergeProposalDialog
								onClose={() => {}}
								request={{
									expectedDiffChecksum: "old-chk",
									expectedSourceRevision: "old-rev",
									proposal: { ...sampleProposal, status: "approved" },
									targetBranch: "main",
								}}
								sessionId="ws-1"
								targetBranch="main"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await flush();
			const btn = Array.from(win.document.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Merge proposal"),
			) as HTMLButtonElement;
			await act(async () => btn.click());
			await flush();
			expect(mergeCalls).toHaveLength(1);
			expect(win.document.body.textContent).toContain("Proposal changed; review again");
			expect(btn.disabled).toBe(true);
			await act(async () => root.unmount());
		});

		await withJsdom(async (win) => {
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<ApproveMergeProposalDialog
								onClose={() => {}}
								request={{ proposal: sampleProposal, targetBranch: null }}
								sessionId="ws-1"
								targetBranch={null}
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await flush();
			expect(win.document.body.textContent).toContain("No target branch available");
			expect(win.document.body.textContent).not.toContain("HEAD");
			const btn = Array.from(win.document.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Approve and merge"),
			) as HTMLButtonElement;
			expect(btn.disabled).toBe(true);
			await act(async () => root.unmount());
		});
	});

	test("B5 & W2: change review requests proposalId and ignores Escape when overlay is open", async () => {
		await withJsdom(async (win) => {
			let backCount = 0;
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceChangesReview
								actionableProposal={sampleProposal}
								isRunning
								onApproveMerge={() => {}}
								onBack={() => {
									backCount += 1;
								}}
								onSelectFile={() => {}}
								onSendComments={async () => undefined}
								selectedFile="src/app.ts"
								sessionId="ws-1"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await flush();
			expect(gitCalls.length).toBeGreaterThan(0);
			expect(gitCalls.every((c) => c.proposalId === "prop-1")).toBe(true);
			const approveBtn = Array.from(win.document.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("workspace_proposals_approve_merge"),
			) as HTMLButtonElement | undefined;
			expect(approveBtn?.disabled).toBe(true);
			expect(win.document.body.textContent).toContain(
				"Wait for the current run to finish before approving or merging.",
			);

			const overlay = win.document.createElement("div");
			overlay.setAttribute("role", "alertdialog");
			win.document.body.appendChild(overlay);
			await act(async () => {
				win.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
			});
			expect(backCount).toBe(0);
			overlay.remove();
			await act(async () => {
				win.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
			});
			expect(backCount).toBe(1);
			await act(async () => root.unmount());
		});
	});

	test("W6: hides raw diff meta lines and omits unknown +/- counts", async () => {
		await withJsdom(async (win) => {
			const parsed = parseUnifiedDiff(
				"diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
			);
			const el = win.document.createElement("div");
			win.document.body.appendChild(el);
			const root = createRoot(el);
			await act(async () => {
				root.render(
					<div>
						<WorkspaceChangesFileList
							activeChecksum="x"
							activePath="bin.png"
							commentCounts={new Map()}
							compact={false}
							errorMessage={undefined}
							files={[{ path: "bin.png", status: "M" }]}
							isError={false}
							isPending={false}
							onRetry={() => {}}
							onSelectFile={() => {}}
							readChecksums={{}}
							unavailable={false}
							wide={false}
						/>
						<WorkspaceDiffViewer
							comments={[]}
							disabled={false}
							layout="unified"
							lines={parsed.lines}
							onAddComment={() => {}}
							onAskComment={() => {}}
							onDeleteComment={() => {}}
							path="src/a.ts"
						/>
					</div>,
				);
			});
			expect(el.textContent).not.toContain("+0");
			expect(el.textContent).not.toContain("diff --git");
			expect(el.textContent).not.toContain("--- a/src/a.ts");
			expect(el.textContent).not.toContain("+++ b/src/a.ts");
			await act(async () => root.unmount());
		});
	});
});
