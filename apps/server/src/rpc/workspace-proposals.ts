import { ORPCError } from "@orpc/server";
import { WorkspaceProposalError } from "../services/workspace-proposals.ts";
import { adminBase } from "./base.ts";

async function runProposalRpc<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof WorkspaceProposalError) {
			throw new ORPCError(error.code, {
				data: {
					...(error.files === undefined ? {} : { files: [...error.files] }),
					reasonCode: error.reasonCode,
					...(error.totalFiles === undefined ? {} : { totalFiles: error.totalFiles }),
				},
				message: error.message,
			});
		}
		throw error;
	}
}

export const adminWorkspaceProposalsRouter = {
	merge: adminBase.admin.workspace.proposals.merge.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		return runProposalRpc(() =>
			context.lifecycle.workspaceProposals.merge({
				...(input.expectedDiffChecksum === undefined
					? {}
					: { expectedDiffChecksum: input.expectedDiffChecksum }),
				...(input.expectedSourceRevision === undefined
					? {}
					: { expectedSourceRevision: input.expectedSourceRevision }),
				proposalId: input.proposalId,
				requestedBy: session === undefined ? "webui-admin" : `admin:${session.username}`,
			}),
		);
	}),
	review: adminBase.admin.workspace.proposals.review.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		return runProposalRpc(() =>
			context.lifecycle.workspaceProposals.review({
				decision: input.decision,
				...(input.expectedDiffChecksum === undefined
					? {}
					: { expectedDiffChecksum: input.expectedDiffChecksum }),
				...(input.expectedSourceRevision === undefined
					? {}
					: { expectedSourceRevision: input.expectedSourceRevision }),
				...(input.note === undefined ? {} : { note: input.note }),
				proposalId: input.proposalId,
				requestedBy: session === undefined ? "webui-admin" : `admin:${session.username}`,
			}),
		);
	}),
	submit: adminBase.admin.workspace.proposals.submit.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		return runProposalRpc(() =>
			context.lifecycle.workspaceProposals.submit({
				...(input.motivation === undefined ? {} : { motivation: input.motivation }),
				requestedBy: session === undefined ? "webui-admin" : `admin:${session.username}`,
				...(input.riskAssessment === undefined ? {} : { riskAssessment: input.riskAssessment }),
				...(input.rollbackNotes === undefined ? {} : { rollbackNotes: input.rollbackNotes }),
				sessionId: input.sessionId,
				...(input.title === undefined ? {} : { title: input.title }),
			}),
		);
	}),
};
