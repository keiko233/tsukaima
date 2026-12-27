import { ORPCError } from "@orpc/server";
import { MediaCursorError, MediaNotFoundError } from "../services/media-library-service.ts";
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
};
