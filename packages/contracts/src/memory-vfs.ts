import { z } from "zod";

export const MEMORY_VFS_MAX_BODY_BYTES = 65_536;
export const MEMORY_VFS_MAX_PATH_CHARS = 240;
export const MEMORY_VFS_MAX_SEGMENTS = 8;

export const memoryVfsScopeSchema = z.enum([
	"global",
	"persona",
	"user",
	"conversation",
	"project",
]);
export type MemoryVfsScope = z.infer<typeof memoryVfsScopeSchema>;

export const memoryVfsStatusSchema = z.enum([
	"active",
	"pending",
	"rejected",
	"expired",
	"revoked",
]);
export type MemoryVfsStatus = z.infer<typeof memoryVfsStatusSchema>;

export const memoryVfsPatchOperationSchema = z.enum([
	"create",
	"overwrite",
	"append",
	"replace_text",
	"replace_section",
	"delete",
]);
export type MemoryVfsPatchOperation = z.infer<typeof memoryVfsPatchOperationSchema>;

export const memoryVfsHeadingEntrySchema = z.object({
	endLine: z.number().int().positive(),
	level: z.number().int().min(1).max(4),
	slug: z.string().min(1).max(160),
	startLine: z.number().int().positive(),
	title: z.string().min(1).max(200),
});
export type MemoryVfsHeadingEntry = z.infer<typeof memoryVfsHeadingEntrySchema>;

export const memoryVfsTreeEntrySchema = z.object({
	headingCount: z.number().int().nonnegative(),
	kind: z.string().min(1).max(64),
	lineCount: z.number().int().nonnegative(),
	mountPath: z.string().min(1).max(320),
	pinned: z.boolean(),
	revision: z.number().int().positive(),
	scope: memoryVfsScopeSchema,
	status: memoryVfsStatusSchema,
	summary: z.string().max(400),
	title: z.string().min(1).max(200),
	updatedAt: z.string().min(1),
});
export type MemoryVfsTreeEntry = z.infer<typeof memoryVfsTreeEntrySchema>;

export const memoryVfsGrepMatchSchema = z.object({
	line: z.number().int().positive(),
	mountPath: z.string().min(1).max(320),
	score: z.number(),
	snippet: z.string().max(400),
	summary: z.string().max(400),
	title: z.string().min(1).max(200),
});
export type MemoryVfsGrepMatch = z.infer<typeof memoryVfsGrepMatchSchema>;

export const memoryVfsPatchInputSchema = z.object({
	confidence: z.number().min(0).max(1).optional(),
	content: z.string().max(MEMORY_VFS_MAX_BODY_BYTES).optional(),
	expiresAt: z.string().min(1).max(64).optional(),
	heading: z.string().min(1).max(200).optional(),
	importance: z.number().min(0).max(1).optional(),
	kind: z.string().min(1).max(64).optional(),
	newText: z.string().max(MEMORY_VFS_MAX_BODY_BYTES).optional(),
	oldText: z.string().min(1).max(MEMORY_VFS_MAX_BODY_BYTES).optional(),
	operation: memoryVfsPatchOperationSchema,
	path: z.string().min(1).max(320),
	pinned: z.boolean().optional(),
	summary: z.string().min(1).max(400).optional(),
	title: z.string().min(1).max(200).optional(),
});
export type MemoryVfsPatchInput = z.infer<typeof memoryVfsPatchInputSchema>;
