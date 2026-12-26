import type { OneBotActionMethod } from "./actions.ts";

export const TOOL_DESCRIPTIONS: Record<OneBotActionMethod, string> = {
	deleteGroupFile: "Delete a NapCat group file (disabled by default; admin only).",
	deleteMessage: "Delete one platform message.",
	fetchGroupFile: "Resolve a NapCat group file URL by file id. Defaults to the current group.",
	forwardMessage:
		"Forward one or more existing platform messages by messageId (or [msg:<id>]) to the current chat or an explicit target.",
	groupBan: "Mute one group member for a duration (admin only).",
	groupKick: "Remove one member from a group (admin only).",
	groupLeave: "Leave or dismiss a group (admin only).",
	groupSetAdmin: "Grant or revoke group administrator (admin only).",
	groupSetCard: "Set a group member card name (admin only).",
	groupSetName: "Rename a group (admin only).",
	groupSetSpecialTitle: "Set a group member special title (admin only).",
	groupWholeBan: "Enable or disable whole-group mute (admin only).",
	listGroupFiles: "List NapCat group files. Omit groupId to list files in the current group.",
	listMembers:
		"List or search members of a QQ group (defaults to the current group), returning userId, displayName, card, nickname, role, and title.",
	listTargets:
		"List policy-allowed private and group chat targets known to Tsukaima, highlighting the current conversation.",
	lookupMessage: "Look up one platform message by id (or [msg:<id>]).",
	markRead: "Mark a platform message as read.",
	poke: "Poke a user or group member. Omit target to poke within the current chat.",
	rawAction: "Invoke an allowlisted raw OneBot action (disabled by default).",
	react: "Add or remove an emoji reaction on a message by messageId (or [msg:<id>]).",
	readHistory:
		"Read bounded platform history for the current chat (or an explicit target), including [msg:<id>] references.",
	send: "Send text/mention/media parts to the current chat (when target is omitted) or an explicit private/group target. Use { type: 'mention', userId: '<QQ>' } in parts or the mentions shorthand to emit a real QQ @mention. If you send to the current chat, reply with TSUKAIMA_LURK afterward unless you have genuinely new content for the user.",
	sendForward:
		"Send a combined/forward message bundle to the current chat (when target is omitted) or an explicit target.",
	setAvatar:
		"Change the bot account avatar (disabled by default; admin only). `file` takes a mediaId, sha256, local image path, or http(s) URL.",
	setLongnick: "Change the bot account long nickname (disabled by default; admin only).",
	setOnlineStatus: "Change the bot account online status (disabled by default; admin only).",
	setProfile: "Change bot account profile fields (disabled by default; admin only).",
	setTyping: "Publish a typing/input indicator.",
	uploadGroupFile: "Upload a file into a NapCat group.",
	viewAvatar:
		"Inspect a QQ user avatar or group avatar on demand (defaults to the current sender or peer; pass userId, 'self', or kind='group') and return a canonical mediaId for vision analysis or image editing.",
	viewImage:
		"Inspect an image or sticker on demand by messageId ([msg:<id>]), mediaId, sha256, or the latest image in the current conversation. Accepts a mediaId another tool returned in this conversation, so never send an image to the chat just to look at it.",
};

const TARGET_SCHEMA = {
	additionalProperties: true,
	description:
		"Optional target chat. Omit to target the current conversation, or pass { kind: 'private' | 'group', platformConversationId: '<QQ user_id or group_id>' }.",
	properties: {
		channelId: { type: "string" },
		kind: { enum: ["private", "group"], type: "string" },
		platformConversationId: {
			description: "QQ user_id (for private chat) or group_id (for group chat).",
			type: "string",
		},
	},
	required: ["kind", "platformConversationId"],
	type: "object",
} as const;

const MESSAGE_PART_SCHEMA = {
	additionalProperties: true,
	properties: {
		all: { description: "Set true with type='mention' to @all.", type: "boolean" },
		channelRef: { type: "string" },
		label: { description: "Optional display label for type='mention'.", type: "string" },
		userId: { description: "Target QQ user_id for type='mention'.", type: "string" },
		emotion: {
			description: "Emotion identifier for sticker meme parts (e.g. 'happy', '开心').",
			type: "string",
		},
		fileName: {
			description: "File name for file parts (alias: name).",
			type: "string",
		},
		itemId: {
			description: "Sticker item ID for direct sticker meme resolution.",
			type: "string",
		},
		mediaId: { type: "string" },
		messageId: {
			description: "Message reference ([msg:<id>] or ID) to reuse media from conversation history.",
			type: "string",
		},
		mimeType: { type: "string" },
		name: {
			description: "Alias for fileName on file parts, or sticker query alias.",
			type: "string",
		},
		previewText: { type: "string" },
		query: {
			description: "Search query or emotion alias for sticker meme parts (e.g. '开心').",
			type: "string",
		},
		sha256: { type: "string" },
		sourceUrl: {
			description:
				"HTTP(S) URL for image/audio/video/file parts, or a host-allowlisted local file path that is ingested and sent inline (alias: url).",
			type: "string",
		},
		text: { type: "string" },
		type: {
			enum: ["text", "image", "sticker", "audio", "video", "file", "mention", "channel-native"],
			type: "string",
		},
		url: {
			description: "Alias for sourceUrl on image/audio/video/file parts.",
			type: "string",
		},
	},
	required: ["type"],
	type: "object",
} as const;

export const TOOL_PARAMETERS_BY_METHOD: Record<OneBotActionMethod, Record<string, unknown>> = {
	deleteGroupFile: {
		additionalProperties: true,
		properties: {
			busid: { type: "integer" },
			fileId: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
		},
		required: ["fileId"],
		type: "object",
	},
	deleteMessage: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
		},
		required: ["messageId"],
		type: "object",
	},
	fetchGroupFile: {
		additionalProperties: true,
		properties: {
			busid: { type: "integer" },
			fileId: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
		},
		required: ["fileId"],
		type: "object",
	},
	forwardMessage: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			messageId: {
				description: "Single platform message id (or [msg:<id>]) to forward.",
				type: "string",
			},
			messageIds: {
				description: "Multiple platform message ids (or [msg:<id>] references) to forward.",
				items: { type: "string" },
				type: "array",
			},
			target: TARGET_SCHEMA,
			userId: { type: "string" },
		},
		type: "object",
	},
	groupBan: {
		additionalProperties: true,
		properties: {
			durationSeconds: { minimum: 0, type: "integer" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "durationSeconds"],
		type: "object",
	},
	groupKick: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			rejectAddRequest: { type: "boolean" },
			userId: { type: "string" },
		},
		required: ["userId"],
		type: "object",
	},
	groupLeave: {
		additionalProperties: true,
		properties: {
			dismiss: { type: "boolean" },
			groupId: { type: "string" },
		},
		type: "object",
	},
	groupSetAdmin: {
		additionalProperties: true,
		properties: {
			enable: { type: "boolean" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId"],
		type: "object",
	},
	groupSetCard: {
		additionalProperties: true,
		properties: {
			card: { type: "string" },
			groupId: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "card"],
		type: "object",
	},
	groupSetName: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			groupName: { type: "string" },
		},
		required: ["groupName"],
		type: "object",
	},
	groupSetSpecialTitle: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			title: { type: "string" },
			userId: { type: "string" },
		},
		required: ["userId", "title"],
		type: "object",
	},
	groupWholeBan: {
		additionalProperties: true,
		properties: {
			enable: { type: "boolean" },
			groupId: { type: "string" },
		},
		type: "object",
	},
	listGroupFiles: {
		additionalProperties: true,
		properties: {
			groupId: {
				description: "QQ group_id. Omit to list files in the current group.",
				type: "string",
			},
		},
		type: "object",
	},
	listMembers: {
		additionalProperties: true,
		properties: {
			groupId: { description: "QQ group_id. Omit for current group.", type: "string" },
			limit: { maximum: 200, minimum: 1, type: "integer" },
			query: {
				description: "Optional case-insensitive card/nickname/QQ/title filter.",
				type: "string",
			},
			target: TARGET_SCHEMA,
		},
		type: "object",
	},
	listTargets: {
		additionalProperties: true,
		properties: {
			kind: {
				description: "Optional filter by chat kind ('private' or 'group').",
				enum: ["private", "group"],
				type: "string",
			},
			limit: { maximum: 100, minimum: 1, type: "integer" },
			query: {
				description: "Optional case-insensitive title or platform ID filter.",
				type: "string",
			},
		},
		type: "object",
	},
	lookupMessage: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
			platformMessageId: { type: "string" },
		},
		type: "object",
	},
	markRead: {
		additionalProperties: true,
		properties: {
			messageId: { type: "string" },
		},
		required: ["messageId"],
		type: "object",
	},
	poke: {
		additionalProperties: true,
		properties: {
			groupId: {
				description: "Optional QQ group_id when poking a member inside a group.",
				type: "string",
			},
			target: TARGET_SCHEMA,
			userId: {
				description:
					"QQ user_id to poke. Defaults to the current chat peer or latest sender when omitted.",
				type: "string",
			},
		},
		type: "object",
	},
	rawAction: {
		additionalProperties: true,
		properties: {
			action: { type: "string" },
			params: { additionalProperties: true, type: "object" },
		},
		required: ["action"],
		type: "object",
	},
	react: {
		additionalProperties: true,
		properties: {
			emojiId: { type: "string" },
			messageId: {
				description: "Platform message id (or [msg:<id>] reference) to react to.",
				type: "string",
			},
			set: { type: "boolean" },
		},
		required: ["messageId", "emojiId"],
		type: "object",
	},
	readHistory: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			limit: { maximum: 50, minimum: 1, type: "integer" },
			sinceMs: { minimum: 0, type: "integer" },
			target: TARGET_SCHEMA,
			userId: { type: "string" },
		},
		type: "object",
	},
	send: {
		additionalProperties: true,
		properties: {
			forward: { type: "boolean" },
			groupId: { type: "string" },
			mentions: {
				description:
					"Optional QQ user_ids (or { userId, label, all }) to @mention before the text.",
				items: { type: ["string", "object"] },
				type: "array",
			},
			messageId: {
				description:
					"Optional message reference ([msg:<id>] or ID) from conversation history to resolve media parts from.",
				type: "string",
			},
			parts: {
				description:
					"Ordered message parts. Text and each media part (image, video, audio, sticker, file) are delivered as separate messages in order, e.g. [{ type: 'text', text: 'Hello' }, { type: 'image', mediaId: '...' }, { type: 'video', sourceUrl: '/tmp/out.mp4' }, { type: 'sticker', query: '开心' }].",
				items: MESSAGE_PART_SCHEMA,
				type: "array",
			},
			replyToPlatformMessageId: {
				description:
					"Optional message reference ([msg:<id>] or platform message id) to quote when a reply needs to point at a specific earlier message.",
				type: "string",
			},
			target: TARGET_SCHEMA,
			text: {
				description:
					"Plain-text message shorthand when parts is omitted. Can contain sticker directives/markers like [表情:开心] which will be transformed into native stickers.",
				type: "string",
			},
			userId: { type: "string" },
		},
		type: "object",
	},
	sendForward: {
		additionalProperties: true,
		properties: {
			groupId: { type: "string" },
			messageId: {
				description:
					"Optional message reference ([msg:<id>] or ID) from conversation history to resolve media parts from.",
				type: "string",
			},
			parts: {
				description:
					"Ordered message parts for the forward bundle, e.g. [{ type: 'text', text: 'Hello' }, { type: 'image', messageId: '[msg:123]' }].",
				items: MESSAGE_PART_SCHEMA,
				type: "array",
			},
			target: TARGET_SCHEMA,
			text: { type: "string" },
			userId: { type: "string" },
		},
		type: "object",
	},
	setAvatar: {
		additionalProperties: true,
		properties: {
			file: { type: "string" },
		},
		required: ["file"],
		type: "object",
	},
	setLongnick: {
		additionalProperties: true,
		properties: {
			longnick: { type: "string" },
		},
		required: ["longnick"],
		type: "object",
	},
	setOnlineStatus: {
		additionalProperties: true,
		properties: {
			batteryStatus: { type: "integer" },
			extStatus: { type: "integer" },
			status: { type: "integer" },
		},
		required: ["status"],
		type: "object",
	},
	setProfile: {
		additionalProperties: true,
		properties: {
			company: { type: "string" },
			email: { type: "string" },
			nickname: { type: "string" },
			personalNote: { type: "string" },
			profile: { additionalProperties: true, type: "object" },
		},
		type: "object",
	},
	setTyping: {
		additionalProperties: true,
		properties: {
			target: TARGET_SCHEMA,
			typing: { type: "boolean" },
			userId: { type: "string" },
		},
		type: "object",
	},
	uploadGroupFile: {
		additionalProperties: true,
		properties: {
			file: { type: "string" },
			folder: { type: "string" },
			groupId: {
				description: "QQ group_id. Defaults to the current group when omitted.",
				type: "string",
			},
			name: { type: "string" },
		},
		required: ["file", "name"],
		type: "object",
	},
	viewAvatar: {
		additionalProperties: true,
		properties: {
			groupId: {
				description:
					"QQ group_id when inspecting a group avatar (kind='group'), or optional group scope when inspecting a member avatar.",
				type: "string",
			},
			kind: {
				description:
					"Avatar subject kind: 'user' (default) for a QQ account avatar, or 'group' for a QQ group avatar.",
				enum: ["user", "group"],
				type: "string",
			},
			size: {
				description: "Avatar pixel size on qlogo CDN: 640 (default HD), 140, 100, or 40.",
				enum: [40, 100, 140, 640],
				type: "integer",
			},
			target: TARGET_SCHEMA,
			userId: {
				description:
					"QQ user_id to inspect (or 'self' for the bot's own avatar). Omit to inspect the current sender in group chat or peer in private chat.",
				type: "string",
			},
		},
		type: "object",
	},
	viewImage: {
		additionalProperties: true,
		properties: {
			file: {
				description: "Optional NapCat file reference or URL.",
				type: "string",
			},
			mediaId: {
				description: "Optional canonical mediaId from a message part or another tool result.",
				type: "string",
			},
			messageId: {
				description:
					"Optional platform message id (or [msg:<id>]) containing the image or sticker. Defaults to the latest image/sticker in the current chat.",
				type: "string",
			},
			sha256: {
				description: "Optional content hash of the stored image/sticker.",
				type: "string",
			},
		},
		type: "object",
	},
};
