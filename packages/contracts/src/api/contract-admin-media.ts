import { oc } from "@orpc/contract";
import {
	mediaDeleteInputSchema,
	mediaDeleteOutputSchema,
	mediaDetailSchema,
	mediaFacetsOutputSchema,
	mediaIdInputSchema,
	mediaListInputSchema,
	mediaListOutputSchema,
	mediaSetFavoriteInputSchema,
	mediaSetFavoriteOutputSchema,
	mediaUploadInputSchema,
	mediaUploadOutputSchema,
} from "../media.ts";

export const adminMediaContract = {
	delete: oc.input(mediaDeleteInputSchema).output(mediaDeleteOutputSchema).meta({ audit: true }),
	facets: oc.output(mediaFacetsOutputSchema),
	get: oc.input(mediaIdInputSchema).output(mediaDetailSchema.nullable()),
	list: oc.input(mediaListInputSchema).output(mediaListOutputSchema),
	setFavorite: oc
		.input(mediaSetFavoriteInputSchema)
		.output(mediaSetFavoriteOutputSchema)
		.meta({ audit: true }),
	upload: oc.input(mediaUploadInputSchema).output(mediaUploadOutputSchema).meta({ audit: true }),
};
