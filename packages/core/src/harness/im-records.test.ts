import { describe, expect, test } from "bun:test";
import {
	imEnvelopeRecord,
	imLogState,
	imModelProjection,
	isImEnvelopeRecord,
} from "./im-records.ts";

describe("native IM envelope records", () => {
	test("keeps a stable native model message with its identity", () => {
		const record = imEnvelopeRecord({
			content: [{ content: "Synthetic speaker: hello", type: "text" }],
			id: "im:synthetic-1",
			metadata: { tsukaima: { envelopeId: "synthetic-1" } },
			role: "user",
		});
		expect(isImEnvelopeRecord(record)).toBe(true);
		expect(record.message.id).toBe("im:synthetic-1");
	});

	test("imLogState keeps only identity metadata while imModelProjection retains full media content", () => {
		const bigBase64 = "X".repeat(2048);
		const record = imEnvelopeRecord({
			content: [
				{ content: "Synthetic speaker: [image mediaId=m_1]", type: "text" },
				{ source: { mimeType: "image/png", type: "data", value: bigBase64 }, type: "image" },
			],
			id: "im:synthetic-media-1",
			metadata: { tsukaima: { envelopeId: "synthetic-media-1" } },
			role: "user",
		});

		const reduced = imLogState.record({
			record,
			state: imLogState.initial,
		});
		expect(reduced.messages).toHaveLength(1);
		expect(reduced.messages[0]).toEqual({
			content: "",
			id: "im:synthetic-media-1",
			metadata: { tsukaima: { envelopeId: "synthetic-media-1" } },
			role: "user",
		});
		expect(JSON.stringify(reduced)).not.toContain(bigBase64);

		// Deduplication by id still works on subsequent replays.
		const replay = imLogState.record({ record, state: reduced });
		expect(replay.messages).toHaveLength(1);

		const projected = imModelProjection.record({ messages: [], record });
		expect(projected).toHaveLength(1);
		expect(JSON.stringify(projected)).toContain(bigBase64);
	});
});
