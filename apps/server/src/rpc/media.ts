import { ORPCError } from "@orpc/server";
import { MediaCursorError, MediaNotFoundError } from "../services/media-library-service.ts";
import { MediaUploadError, storeUploadedMedia } from "../services/media-upload.ts";
import { adminBase } from "./base.ts";

async function runMediaRpc<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof MediaCursorError) {
			throw new ORPCError("BAD_REQUEST", { message: error.message });
		}
		if (error instanceof MediaNotFoundError) {
			throw new ORPCError("NOT_FOUND", { message: error.message });
		}
		if (error instanceof MediaUploadError) {
			throw new ORPCError(error.code, { message: error.message, status: error.status });
		}
		throw error;
	}
}

export const adminMediaRouter = {
	delete: adminBase.admin.media.delete.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		return runMediaRpc(() =>
			context.lifecycle.mediaLibrary.delete(
				input,
				session === undefined ? undefined : `admin:${session.username}`,
			),
		);
	}),
	facets: adminBase.admin.media.facets.handler(async ({ context }) =>
		runMediaRpc(() => context.lifecycle.mediaLibrary.facets()),
	),
	get: adminBase.admin.media.get.handler(async ({ context, input }) =>
		runMediaRpc(() => context.lifecycle.mediaLibrary.get(input.mediaId)),
	),
	list: adminBase.admin.media.list.handler(async ({ context, input }) =>
		runMediaRpc(() => context.lifecycle.mediaLibrary.list(input)),
	),
	setFavorite: adminBase.admin.media.setFavorite.handler(async ({ context, input }) =>
		runMediaRpc(() => context.lifecycle.mediaLibrary.setFavorite(input)),
	),
	upload: adminBase.admin.media.upload.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		return runMediaRpc(async () => {
			const uploaded = await storeUploadedMedia({
				...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
				file: input.file,
				maxBytes: context.lifecycle.config.mediaUploadMaxBytes,
				media: context.lifecycle.media,
			});
			await context.lifecycle.writeAudit({
				action: "media.upload",
				...(session === undefined ? {} : { actorId: `admin:${session.username}` }),
				payload: {
					kind: uploaded.kind,
					mediaId: uploaded.mediaId,
					mimeType: uploaded.mimeType,
					sizeBytes: uploaded.sizeBytes,
				},
				result: "ok",
				targetId: uploaded.mediaId,
				targetKind: "media",
			});
			return uploaded;
		});
	}),
};
