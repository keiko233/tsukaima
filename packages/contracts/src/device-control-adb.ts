import { z } from "zod";

const HOSTNAME_PATTERN =
	/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/u;
const IPV4_PATTERN =
	/^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const BRACKETED_IPV6_PATTERN = /^\[[0-9a-fA-F:]+(?:%[a-zA-Z0-9_.-]+)?\]$/u;

export function parseAdbEndpointParts(raw: string): {
	readonly host: string;
	readonly normalized: string;
	readonly port: number;
} | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 253 || trimmed.startsWith("-")) {
		return null;
	}
	if (/[\s\0;&|`$<>\\'"#*?~()]/u.test(trimmed)) {
		return null;
	}

	let hostPart: string;
	let portPart: string;
	if (trimmed.startsWith("[")) {
		const closeIdx = trimmed.indexOf("]:");
		if (closeIdx === -1) return null;
		hostPart = trimmed.slice(0, closeIdx + 1);
		portPart = trimmed.slice(closeIdx + 2);
		if (!BRACKETED_IPV6_PATTERN.test(hostPart)) return null;
	} else {
		const colonIdx = trimmed.indexOf(":");
		if (colonIdx <= 0 || trimmed.indexOf(":", colonIdx + 1) !== -1) return null;
		hostPart = trimmed.slice(0, colonIdx);
		portPart = trimmed.slice(colonIdx + 1);
		if (!IPV4_PATTERN.test(hostPart) && !HOSTNAME_PATTERN.test(hostPart)) {
			return null;
		}
	}

	if (!/^\d{1,5}$/u.test(portPart)) return null;
	const port = Number(portPart);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;

	return {
		host: hostPart,
		normalized: `${hostPart}:${port}`,
		port,
	};
}

export const adbEndpointSchema = z
	.string()
	.trim()
	.min(3)
	.max(253)
	.refine((val) => parseAdbEndpointParts(val) !== null, {
		message: "Expected valid host:port endpoint (e.g. 192.168.1.50:37123 or [::1]:5555)",
	})
	.transform((val) => parseAdbEndpointParts(val)!.normalized);

export const adbPairingCodeSchema = z
	.string()
	.trim()
	.regex(/^\d{6}$/u, "Expected 6-digit Android Wireless Debugging pairing code");

export const adbDeviceConnectionStateSchema = z.enum([
	"device",
	"unauthorized",
	"offline",
	"connecting",
	"authorizing",
	"no-permissions",
	"unknown",
]);
export type AdbDeviceConnectionState = z.infer<typeof adbDeviceConnectionStateSchema>;

export const adbDeviceEntrySchema = z.object({
	model: z.string().min(1).optional(),
	product: z.string().min(1).optional(),
	saved: z.boolean().optional(),
	serial: z.string().min(1),
	state: adbDeviceConnectionStateSchema,
	transportId: z.string().min(1).optional(),
});
export type AdbDeviceEntry = z.infer<typeof adbDeviceEntrySchema>;

export const adbMdnsServiceSchema = z.object({
	endpoint: adbEndpointSchema,
	kind: z.enum(["pairing", "connect"]),
	serviceName: z.string().min(1),
	serviceType: z.string().min(1),
});
export type AdbMdnsService = z.infer<typeof adbMdnsServiceSchema>;

export const adbSavedEndpointSchema = z.object({
	addedAtMs: z.number().int().nonnegative(),
	endpoint: adbEndpointSchema,
	label: z.string().trim().min(1).max(80).optional(),
	lastConnectedAtMs: z.number().int().nonnegative().optional(),
	lastError: z.string().max(300).optional(),
});
export type AdbSavedEndpoint = z.infer<typeof adbSavedEndpointSchema>;

export const adbHostStatusSchema = z.object({
	adbVersion: z.string().min(1).optional(),
	available: z.boolean(),
	devices: z.array(adbDeviceEntrySchema),
	enabled: z.boolean(),
	error: z.string().max(400).optional(),
	keyDir: z.string().min(1),
	keyPersisted: z.boolean(),
	lastReconcileAtMs: z.number().int().nonnegative().optional(),
	mdnsAvailable: z.boolean(),
	mdnsServices: z.array(adbMdnsServiceSchema),
	savedEndpoints: z.array(adbSavedEndpointSchema),
});
export type AdbHostStatus = z.infer<typeof adbHostStatusSchema>;

export const adbPairInputSchema = z.object({
	connectEndpoint: adbEndpointSchema.optional(),
	endpoint: adbEndpointSchema,
	label: z.string().trim().min(1).max(80).optional(),
	pairingCode: adbPairingCodeSchema,
	remember: z.boolean().default(true),
});
export type AdbPairInput = z.infer<typeof adbPairInputSchema>;

export const adbPairResultSchema = z.object({
	connectMessage: z.string().optional(),
	connected: z.boolean().optional(),
	message: z.string(),
	paired: z.boolean(),
	status: adbHostStatusSchema,
});
export type AdbPairResult = z.infer<typeof adbPairResultSchema>;

export const adbConnectInputSchema = z.object({
	endpoint: adbEndpointSchema,
	label: z.string().trim().min(1).max(80).optional(),
	remember: z.boolean().default(true),
});
export type AdbConnectInput = z.infer<typeof adbConnectInputSchema>;

export const adbConnectResultSchema = z.object({
	connected: z.boolean(),
	endpoint: adbEndpointSchema,
	message: z.string(),
	status: adbHostStatusSchema,
});
export type AdbConnectResult = z.infer<typeof adbConnectResultSchema>;

export const adbDisconnectInputSchema = z.object({
	endpoint: adbEndpointSchema,
	forget: z.boolean().default(false),
});
export type AdbDisconnectInput = z.infer<typeof adbDisconnectInputSchema>;

export const adbDisconnectResultSchema = z.object({
	disconnected: z.boolean(),
	endpoint: adbEndpointSchema,
	message: z.string(),
	status: adbHostStatusSchema,
});
export type AdbDisconnectResult = z.infer<typeof adbDisconnectResultSchema>;
