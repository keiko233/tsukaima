import { expect, test } from "bun:test";
import type { PluginMediaApi } from "@tsukaima/sdk";
import { resolveAvatarUploadFile } from "./set-avatar.ts";

const MEDIA_ID = "00000000-0000-4000-8000-000000000001";

const media = {
	findById: async (id: string) => (id === MEDIA_ID ? { id, mimeType: "image/png" } : undefined),
	readBytes: async () => Uint8Array.from([1, 2, 3]),
} as unknown as PluginMediaApi;

test("turns stored media references into inline bytes", async () => {
	for (const file of [MEDIA_ID, `tsukaima://media/${MEDIA_ID}`]) {
		expect(await resolveAvatarUploadFile({ file }, media)).toBe("base64://AQID");
	}
});

test("passes references NapCat can read straight through", async () => {
	for (const file of ["https://example.test/a.png", "base64://AQID"]) {
		expect(await resolveAvatarUploadFile({ file }, media)).toBe(file);
	}
});

test("rejects a media id that does not exist", async () => {
	await expect(
		resolveAvatarUploadFile({ file: "tsukaima://media/missing" }, media),
	).rejects.toThrow("avatar media not found");
});
