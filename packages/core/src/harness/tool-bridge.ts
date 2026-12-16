import { TOOL_SEARCH_TOOL_NAME, type Extension, type ToolRegistration } from "../model-types.ts";
import {
	type AnyTool,
	type ContentPart,
	type JSONSchema,
	convertSchemaToJsonSchema,
	isContentPart,
	isContentPartArray,
	searchLazyTools,
	toolDefinition,
} from "@tanstack/ai";
import type { RawHostToolInfo, ToolDescriptionResolver } from "./chat-host-types.ts";
import { filterToolsForSurface } from "./surface-isolation.ts";
import {
	RESERVED_CODING_TOOL_NAMES,
	type TsukaimaToolRegistration,
	type TsukaimaToolSurface,
} from "./types.ts";

export interface ThreadToolAccessState {
	readonly allowlist?: readonly string[] | undefined;
	readonly discovered?: readonly string[] | undefined;
	readonly removed?: readonly string[] | undefined;
}

export interface BridgedToolEntry {
	readonly aliases: readonly string[];
	readonly callers: readonly ("model" | "tools")[] | undefined;
	readonly canonicalName?: string | undefined;
	readonly description: string;
	readonly extensionName: string;
	readonly lazy: boolean;
	readonly modelName?: string | undefined;
	readonly name: string;
	readonly parameters: unknown;
	readonly registration: TsukaimaToolRegistration;
	readonly surface: TsukaimaToolSurface;
	readonly tool: AnyTool;
	readonly visibility: "internal" | "model";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeJsonSchema(raw: unknown): JSONSchema {
	if (isPlainRecord(raw)) {
		const copy = JSON.parse(JSON.stringify(raw)) as JSONSchema;
		if (copy.type === undefined) copy.type = "object";
		if (copy.type === "object" && copy.properties === undefined) copy.properties = {};
		return copy;
	}
	return { properties: {}, type: "object" };
}

function toolJsonSchema(tool: AnyTool): JSONSchema {
	if (tool.inputSchema === undefined) return { properties: {}, type: "object" };
	const converted = convertSchemaToJsonSchema(tool.inputSchema);
	return converted ?? { properties: {}, type: "object" };
}

function toolWithDescription(tool: AnyTool, description: string): AnyTool {
	if (tool.description === description) return tool;
	return {
		...tool,
		description,
	};
}

function entryAnswersTo(entry: BridgedToolEntry, candidateName: string): boolean {
	return (
		entry.name === candidateName ||
		entry.canonicalName === candidateName ||
		entry.aliases.includes(candidateName)
	);
}

function namesIncludeEntry(names: ReadonlySet<string>, entry: BridgedToolEntry): boolean {
	if (names.has(entry.name)) return true;
	if (entry.canonicalName !== undefined && names.has(entry.canonicalName)) return true;
	return entry.aliases.some((alias) => names.has(alias));
}

export interface UnwrapDurableToolResultOptions {
	readonly onEphemeralMedia?: ((parts: readonly ContentPart[]) => void) | undefined;
}

function isInlineDataMediaPart(part: ContentPart): boolean {
	return (
		part.type !== "text" &&
		"source" in part &&
		typeof part.source === "object" &&
		part.source !== null &&
		"type" in part.source &&
		part.source.type === "data"
	);
}

export function unwrapDurableToolResult(
	result: unknown,
	options?: UnwrapDurableToolResultOptions,
): unknown {
	if (result === undefined || result === null) return "";
	if (isContentPartArray(result)) {
		if (options?.onEphemeralMedia === undefined) return result;
		const ephemeral: ContentPart[] = [];
		const durable: ContentPart[] = [];
		for (const part of result) {
			if (isInlineDataMediaPart(part)) ephemeral.push(part);
			else durable.push(part);
		}
		if (ephemeral.length === 0) return result;
		options.onEphemeralMedia(ephemeral);
		if (durable.length === 0) return "[inline media attached for current turn]";
		if (durable.every((part) => part.type === "text")) {
			return durable.map((part) => part.content).join("\n");
		}
		return durable;
	}
	if (!isPlainRecord(result)) return result;

	const hasOutputArray = Array.isArray(result.output);
	const blocks = hasOutputArray
		? (result.output as readonly unknown[])
		: Array.isArray(result.content)
			? (result.content as readonly unknown[])
			: undefined;
	if (blocks === undefined && !Array.isArray(result.images)) return result;

	const texts: string[] = [];
	const mediaParts: ContentPart[] = [];
	for (const block of blocks ?? []) {
		if (!isPlainRecord(block)) continue;
		if (block.type === "text") {
			if (typeof block.text === "string") {
				texts.push(block.text);
			} else if (typeof block.content === "string") {
				texts.push(block.content);
			}
			continue;
		}
		if (
			block.type === "image" &&
			typeof block.data === "string" &&
			block.data.length > 0 &&
			typeof block.mimeType === "string" &&
			block.mimeType.length > 0
		) {
			mediaParts.push({
				source: { mimeType: block.mimeType, type: "data", value: block.data },
				type: "image",
			});
			continue;
		}
		if (isContentPart(block)) {
			mediaParts.push(block);
		}
	}

	if (!hasOutputArray && Array.isArray(result.images)) {
		for (const img of result.images) {
			if (
				isPlainRecord(img) &&
				typeof img.data === "string" &&
				img.data.length > 0 &&
				typeof img.mimeType === "string" &&
				img.mimeType.length > 0
			) {
				mediaParts.push({
					source: { mimeType: img.mimeType, type: "data", value: img.data },
					type: "image",
				});
			}
		}
	}

	const combined =
		texts.length > 0 ? texts.join("\n") : mediaParts.length > 0 ? "" : JSON.stringify(result);
	if (result.isError === true) {
		throw new Error(combined.length > 0 ? combined : "Tool execution failed");
	}
	if (mediaParts.length > 0) {
		if (options?.onEphemeralMedia !== undefined) {
			const ephemeral = mediaParts.filter(isInlineDataMediaPart);
			const durableMedia = mediaParts.filter((part) => !isInlineDataMediaPart(part));
			if (ephemeral.length > 0) {
				options.onEphemeralMedia(ephemeral);
				if (durableMedia.length === 0) {
					return combined.length > 0 ? combined : "[inline media attached for current turn]";
				}
				const parts: ContentPart[] = [];
				if (combined.length > 0) {
					parts.push({ content: combined, type: "text" });
				}
				parts.push(...durableMedia);
				return parts;
			}
		}
		const parts: ContentPart[] = [];
		if (combined.length > 0) {
			parts.push({ content: combined, type: "text" });
		}
		parts.push(...mediaParts);
		return parts;
	}
	return combined;
}

function convertLegacyTool(
	reg: ToolRegistration,
	extensionName: string,
	resolveThreadId: () => string,
	onEphemeralToolImages?: (callId: string, parts: readonly ContentPart[]) => void,
): BridgedToolEntry {
	const withMeta = reg as ToolRegistration & {
		readonly aliases?: readonly string[];
		readonly canonicalName?: string;
		readonly surface?: TsukaimaToolSurface;
	};
	const surface: TsukaimaToolSurface = withMeta.surface ?? "both";
	const schema = normalizeJsonSchema(reg.parameters);
	const serverTool = toolDefinition({
		description: reg.description,
		inputSchema: schema,
		name: reg.name,
	}).server(async (args, ctx) => {
		const conversationId = resolveThreadId();
		const callId = (ctx as { toolCallId?: string } | undefined)?.toolCallId ?? "";
		const api = {
			callId,
			conversationId,
			now: () => Date.now(),
			taskId: conversationId,
		} as unknown as Parameters<ToolRegistration["execute"]>[1];
		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
		const toolContext = (signal === undefined
			? {}
			: { abortSignal: signal, signal }) as unknown as Parameters<ToolRegistration["execute"]>[2];
		const input = isPlainRecord(args) ? args : {};
		const result = await reg.execute(input, api, toolContext);
		return unwrapDurableToolResult(
			result,
			onEphemeralToolImages === undefined || callId.length === 0
				? undefined
				: {
						onEphemeralMedia: (parts) => {
							onEphemeralToolImages(callId, parts);
						},
					},
		);
	});

	const registration: TsukaimaToolRegistration = {
		...(reg.deferred === true ? { lazy: true } : {}),
		name: reg.name,
		surface,
		tool: serverTool,
		visibility: "model",
	};

	return {
		aliases: withMeta.aliases ?? [],
		callers: reg.callers,
		...(withMeta.canonicalName === undefined ? {} : { canonicalName: withMeta.canonicalName }),
		description: reg.description,
		extensionName,
		lazy: reg.deferred === true,
		name: reg.name,
		parameters: schema,
		registration,
		surface,
		tool: serverTool,
		visibility: "model",
	};
}

function convertNativeRegistration(
	reg: TsukaimaToolRegistration,
	extensionName = "native",
): BridgedToolEntry {
	const schema = toolJsonSchema(reg.tool);
	return {
		aliases: [],
		callers: ["model"],
		...(reg.modelName === undefined ? {} : { modelName: reg.modelName }),
		description: reg.tool.description,
		extensionName,
		lazy: reg.lazy === true || reg.tool.lazy === true,
		name: reg.name,
		parameters: schema,
		registration: reg,
		surface: reg.surface,
		tool: reg.tool,
		visibility: reg.visibility ?? "model",
	};
}

export class ChatToolCatalog {
	private readonly legacyExtensions = new Map<string, Extension>();
	private readonly nativeRegistrations: TsukaimaToolRegistration[] = [];
	private entries: BridgedToolEntry[] = [];
	private resolveDescription: ToolDescriptionResolver | undefined;

	constructor(resolveDescription?: ToolDescriptionResolver) {
		this.resolveDescription = resolveDescription;
	}

	setDescriptionResolver(resolver: ToolDescriptionResolver | undefined): void {
		this.resolveDescription = resolver;
	}

	replaceLegacyExtensions(extensions: readonly Extension[]): void {
		this.legacyExtensions.clear();
		for (const ext of extensions) {
			this.legacyExtensions.set(ext.name, ext);
		}
		this.rebuild();
	}

	setNativeRegistrations(registrations: readonly TsukaimaToolRegistration[]): void {
		this.nativeRegistrations.splice(0, this.nativeRegistrations.length, ...registrations);
		this.rebuild();
	}

	private rebuild(): void {
		const next: BridgedToolEntry[] = [];
		const seen = new Set<string>();
		for (const reg of this.nativeRegistrations) {
			if (seen.has(reg.name)) continue;
			seen.add(reg.name);
			next.push(convertNativeRegistration(reg));
		}
		for (const [extName, ext] of this.legacyExtensions) {
			for (const tool of ext.tools ?? []) {
				if (seen.has(tool.name)) continue;
				seen.add(tool.name);
				next.push(convertLegacyTool(tool, extName, () => ""));
			}
		}
		this.entries = next;
	}

	/** All bridged entries (before surface filtering). */
	allEntries(): readonly BridgedToolEntry[] {
		this.rebuild();
		return this.entries;
	}

	/** Raw unmodified tool metadata for `rawTools()`. */
	rawTools(): readonly RawHostToolInfo[] {
		const list: RawHostToolInfo[] = [];
		for (const [extensionName, ext] of this.legacyExtensions) {
			for (const tool of ext.tools ?? []) {
				const withMeta = tool as ToolRegistration & {
					readonly canonicalName?: string;
					readonly surface?: TsukaimaToolSurface;
				};
				list.push({
					...(withMeta.canonicalName === undefined
						? {}
						: { canonicalName: withMeta.canonicalName }),
					deferred: tool.deferred === true,
					description: tool.description,
					extensionName,
					name: tool.name,
					parameters: tool.parameters,
					surface: withMeta.surface ?? "both",
				});
			}
		}
		for (const reg of this.nativeRegistrations) {
			list.push({
				deferred: reg.lazy === true || reg.tool.lazy === true,
				description: reg.tool.description,
				extensionName: "native",
				name: reg.name,
				parameters: toolJsonSchema(reg.tool),
				surface: reg.surface,
			});
		}
		return list;
	}

	modelToolNamesNotForSurface(surface: "chat" | "coding" | "goal"): readonly string[] {
		this.rebuild();
		return this.entries
			.filter((entry) => {
				if (entry.surface === "both") return false;
				if (surface === "goal") return entry.surface === "coding";
				return entry.surface !== surface;
			})
			.map((entry) => entry.name);
	}

	effectiveDescription(entry: BridgedToolEntry): string {
		if (this.resolveDescription === undefined) return entry.description;
		const overridden = this.resolveDescription({
			...(entry.canonicalName === undefined ? {} : { canonicalName: entry.canonicalName }),
			description: entry.description,
			name: entry.name,
		});
		return overridden !== undefined && overridden.length > 0 ? overridden : entry.description;
	}

	/**
	 * Resolve offered & deferred entries for a specific conversation thread,
	 * enforcing strict chat surface isolation for non-workspace threads and per-conversation policy filters.
	 */
	resolveForThread(
		access: ThreadToolAccessState,
		omittedWhenUnconfigured?: readonly string[],
		surface: "chat" | "workspace" | "goal" = "chat",
	): {
		readonly deferred: readonly BridgedToolEntry[];
		readonly offered: readonly BridgedToolEntry[];
	} {
		this.rebuild();
		const allowedBySurface = filterToolsForSurface(
			this.entries.map((entry) => entry.registration),
			surface,
		);
		const allowedNames = new Set(allowedBySurface.map((tool) => tool.name));
		const removedSet = new Set(
			access.removed ?? (access.allowlist === undefined ? (omittedWhenUnconfigured ?? []) : []),
		);
		const allowlistSet = access.allowlist === undefined ? undefined : new Set(access.allowlist);
		const discoveredSet = new Set(access.discovered ?? []);

		const offered: BridgedToolEntry[] = [];
		const deferred: BridgedToolEntry[] = [];

		for (const entry of this.entries) {
			if (entry.visibility === "internal") continue;
			if (entry.callers !== undefined && !entry.callers.includes("model")) continue;
			if (!allowedNames.has(entry.name)) continue;
			if (
				(surface === "chat" || surface === "goal") &&
				(RESERVED_CODING_TOOL_NAMES.has(entry.name) || entry.surface === "coding")
			)
				continue;

			if (namesIncludeEntry(removedSet, entry)) continue;

			if (allowlistSet !== undefined) {
				if (!namesIncludeEntry(allowlistSet, entry)) continue;
				offered.push(entry);
				continue;
			}

			const isDiscovered = namesIncludeEntry(discoveredSet, entry);
			if (entry.lazy && !isDiscovered) {
				deferred.push(entry);
			} else {
				offered.push(entry);
			}
		}

		return { deferred, offered };
	}

	/**
	 * Build the TanStack AI `AnyTool[]` ready for `chat()` / `onConfig` for a given thread,
	 * binding `threadId` to legacy `execute(args, { conversationId })` and exposing `tool_search`
	 * whenever deferred tools remain undiscovered.
	 */
	buildChatToolsForThread(input: {
		readonly access: ThreadToolAccessState;
		readonly onDiscovered: (names: readonly string[]) => Promise<void> | void;
		readonly onEphemeralToolImages?:
			| ((callId: string, parts: readonly ContentPart[]) => void)
			| undefined;
		readonly surface?: "chat" | "workspace" | "goal" | undefined;
		readonly threadId: string;
	}): AnyTool[] {
		const { deferred, offered } = this.resolveForThread(
			input.access,
			undefined,
			input.surface ?? "chat",
		);
		const bindEntry = (entry: BridgedToolEntry): AnyTool => {
			const desc = this.effectiveDescription(entry);
			// Rebind legacy tools with the concrete threadId on execution
			const legacyExt = this.legacyExtensions.get(entry.extensionName);
			const legacyReg = legacyExt?.tools?.find((candidate) => candidate.name === entry.name);
			if (legacyReg !== undefined) {
				const rebound = convertLegacyTool(
					legacyReg,
					entry.extensionName,
					() => input.threadId,
					input.onEphemeralToolImages,
				);
				return toolWithDescription(rebound.tool, desc);
			}
			return toolWithDescription(entry.tool, desc);
		};

		const tools: AnyTool[] = offered.map(bindEntry);

		if (deferred.length > 0 || (input.access.discovered?.length ?? 0) > 0) {
			const searchTool = toolDefinition({
				description:
					"Search and load additional deferred tools by keyword query or exact tool names before calling them.",
				inputSchema: {
					properties: {
						names: {
							description: "Exact tool names to load.",
							items: { type: "string" },
							type: "array",
						},
						query: {
							description: "Keyword query describing the capability you need.",
							type: "string",
						},
						toolNames: {
							description: "Alias for names.",
							items: { type: "string" },
							type: "array",
						},
					},
					type: "object",
				} satisfies JSONSchema,
				name: TOOL_SEARCH_TOOL_NAME,
			}).server(async (rawArgs) => {
				const args = isPlainRecord(rawArgs) ? rawArgs : {};
				const requestedNames = new Set<string>();
				for (const key of ["names", "toolNames"] as const) {
					const val = args[key];
					if (Array.isArray(val)) {
						for (const item of val) {
							if (typeof item === "string" && item.trim().length > 0) {
								requestedNames.add(item.trim());
							}
						}
					}
				}
				const query = typeof args.query === "string" ? args.query.trim() : "";
				const allAvailable = [...deferred, ...offered];
				const matched: BridgedToolEntry[] = [];
				const seenMatched = new Set<string>();
				const errors: string[] = [];

				for (const requested of requestedNames) {
					const found = allAvailable.find((entry) => entryAnswersTo(entry, requested));
					if (found !== undefined) {
						if (!seenMatched.has(found.name)) {
							seenMatched.add(found.name);
							matched.push(found);
						}
					} else {
						errors.push(`Unknown tool: ${requested}`);
					}
				}

				if (query.length > 0) {
					const searchable = deferred.map((entry) => ({
						description: `${entry.canonicalName ?? ""} ${this.effectiveDescription(entry)}`,
						entry,
						name: entry.name,
					}));
					const ranked = searchLazyTools(searchable, query, 10);
					for (const item of ranked) {
						if (!seenMatched.has(item.entry.name)) {
							seenMatched.add(item.entry.name);
							matched.push(item.entry);
						}
					}
					if (ranked.length === 0 && matched.length === 0) {
						// Also check normalized tokens against canonicalName/name/description
						const tokens = query
							.toLocaleLowerCase()
							.split(/\s+/u)
							.filter((token) => token.length > 0);
						for (const entry of deferred) {
							const haystack =
								`${entry.name} ${entry.canonicalName ?? ""} ${this.effectiveDescription(entry)}`.toLocaleLowerCase();
							if (
								tokens.some((token) => haystack.includes(token)) &&
								!seenMatched.has(entry.name)
							) {
								seenMatched.add(entry.name);
								matched.push(entry);
							}
						}
					}
				}

				const newlyDiscovered = matched.filter((entry) => entry.lazy).map((entry) => entry.name);
				if (newlyDiscovered.length > 0) {
					await input.onDiscovered(newlyDiscovered);
				}

				return {
					...(errors.length > 0 ? { errors } : {}),
					tools: matched.map((entry) => ({
						description: this.effectiveDescription(entry),
						inputSchema: normalizeJsonSchema(entry.parameters),
						name: entry.name,
					})),
				};
			});

			// Expose tool_search if deferred tools remain or it isn't already in offered
			if (!tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME)) {
				tools.push(searchTool);
			}
		}

		return tools;
	}

	/** Inspect tools & estimated token sizes for `inspectConversationContext`. */
	inspectForThread(
		access: ThreadToolAccessState,
		omittedWhenUnconfigured?: readonly string[],
		surface: "chat" | "workspace" | "goal" = "chat",
	): {
		readonly deferred: readonly { description: string; name: string; schema: JSONSchema }[];
		readonly offered: readonly { description: string; name: string; schema: JSONSchema }[];
	} {
		const { deferred, offered } = this.resolveForThread(access, omittedWhenUnconfigured, surface);
		const offeredList = offered.map((entry) => ({
			description: this.effectiveDescription(entry),
			name: entry.name,
			schema: normalizeJsonSchema(entry.parameters),
		}));
		const deferredList = deferred.map((entry) => ({
			description: this.effectiveDescription(entry),
			name: entry.name,
			schema: normalizeJsonSchema(entry.parameters),
		}));
		if (
			(deferredList.length > 0 || (access.discovered?.length ?? 0) > 0) &&
			!offeredList.some((item) => item.name === TOOL_SEARCH_TOOL_NAME)
		) {
			offeredList.push({
				description:
					"Search and load additional deferred tools by keyword query or exact tool names before calling them.",
				name: TOOL_SEARCH_TOOL_NAME,
				schema: {
					properties: {
						names: { items: { type: "string" }, type: "array" },
						query: { type: "string" },
						toolNames: { items: { type: "string" }, type: "array" },
					},
					type: "object",
				},
			});
		}
		return { deferred: deferredList, offered: offeredList };
	}
}
