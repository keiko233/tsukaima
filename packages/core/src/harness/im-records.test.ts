import { describe, expect, test } from "bun:test";
import { imEnvelopeRecord, isImEnvelopeRecord } from "./im-records.ts";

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
});
