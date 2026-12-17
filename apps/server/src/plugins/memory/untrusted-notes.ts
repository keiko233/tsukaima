const GOAL_NOTEBOOK_MOUNT_PREFIX = "/projects/goal-";
const UNTRUSTED_NOTEBOOK_NOTES_TAG = "untrusted-notebook-notes";

export function isGoalNotebookMountPath(mountPath: string): boolean {
	return mountPath.startsWith(GOAL_NOTEBOOK_MOUNT_PREFIX);
}

export function wrapUntrustedNotebookNotes(value: string): string {
	return `<${UNTRUSTED_NOTEBOOK_NOTES_TAG}>\n${value}\n</${UNTRUSTED_NOTEBOOK_NOTES_TAG}>`;
}
