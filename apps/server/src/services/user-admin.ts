import { eq } from "drizzle-orm";
import type { UsersUpdateInput } from "@tsukaima/contracts";
import { users, type TsukaimaDatabase } from "@tsukaima/db";

export class UserNotFoundError extends Error {
	constructor(userId: string) {
		super(`User not found: ${userId}`);
		this.name = "UserNotFoundError";
	}
}

export interface UpdateUserRecordResult {
	readonly changed: boolean;
	readonly changedFields: readonly ("notes" | "preferredName" | "trustLevel")[];
	readonly newTrustLevel: string;
	readonly oldTrustLevel: string;
}

function normalizeNullableText(value: string | null): string | null {
	if (value === null) return null;
	const trimmed = value.trim();
	return trimmed.length === 0 ? null : trimmed;
}

export function updateUserRecord(
	database: TsukaimaDatabase,
	input: UsersUpdateInput,
	now = new Date().toISOString(),
): UpdateUserRecordResult {
	return database.transaction((tx) => {
		const [existing] = tx
			.select()
			.from(users)
			.where(eq(users.id, input.userId))
			.limit(1)
			.all();
		if (existing === undefined) {
			throw new UserNotFoundError(input.userId);
		}
		const nextTrustLevel = input.trustLevel ?? existing.trustLevel;
		const nextPreferredName =
			input.preferredName === undefined
				? existing.preferredName
				: normalizeNullableText(input.preferredName);
		const nextNotes =
			input.notes === undefined ? existing.notes : normalizeNullableText(input.notes);
		const changedFields: ("notes" | "preferredName" | "trustLevel")[] = [];
		if (nextTrustLevel !== existing.trustLevel) changedFields.push("trustLevel");
		if (nextPreferredName !== existing.preferredName) changedFields.push("preferredName");
		if (nextNotes !== existing.notes) changedFields.push("notes");

		if (changedFields.length > 0) {
			tx.update(users)
				.set({
					notes: nextNotes,
					preferredName: nextPreferredName,
					trustLevel: nextTrustLevel,
					updatedAt: now,
				})
				.where(eq(users.id, input.userId))
				.run();
		}

		return {
			changed: changedFields.length > 0,
			changedFields,
			newTrustLevel: nextTrustLevel,
			oldTrustLevel: existing.trustLevel,
		};
	});
}
