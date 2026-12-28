import type { TaskSchemaValues } from "./task-schema";

export interface TaskDraft {
	readonly values: TaskSchemaValues;
	readonly rawText: string;
}

const taskDrafts = new Map<string, TaskDraft>();
const textDrafts = new Map<string, string>();

export function getTaskDraft(itemId: string): TaskDraft | undefined {
	return taskDrafts.get(itemId);
}

export function setTaskDraft(itemId: string, draft: TaskDraft): void {
	taskDrafts.set(itemId, draft);
}

export function clearTaskDraft(itemId: string): void {
	taskDrafts.delete(itemId);
}

export function getTextDraft(key: string): string {
	return textDrafts.get(key) ?? "";
}

export function setTextDraft(key: string, value: string): void {
	if (value.length === 0) textDrafts.delete(key);
	else textDrafts.set(key, value);
}

export function clearTextDraft(key: string): void {
	textDrafts.delete(key);
}

export function resetInboxDraftsForTest(): void {
	taskDrafts.clear();
	textDrafts.clear();
}
