import { z } from "zod";

export const PlaneBindingStatusSchema = z.enum(["standalone", "bound", "unbound_restricted"]);
export type PlaneBindingStatus = z.infer<typeof PlaneBindingStatusSchema>;

/**
 * Capability handshake preventing silent security degradation when PR 1..4
 * land incrementally across deployments.
 */
export const PlaneCapabilitiesSchema = z.object({
	hasKernelExecIsolation: z.boolean().default(false),
	hasNftablesWaydroidIsolation: z.boolean().default(false),
	hasRealtimeTouchTransport: z.boolean().default(false),
	hasRelativePointerTransport: z.boolean().default(false),
	hasWaydroidBinding: z.boolean().default(false),
	planeId: z.string().min(1),
	waydroidDetected: z.boolean().default(false),
});
export type PlaneCapabilities = z.infer<typeof PlaneCapabilitiesSchema>;

export function resolvePlaneBindingStatus(capabilities: PlaneCapabilities): PlaneBindingStatus {
	if (!capabilities.waydroidDetected) {
		return "standalone";
	}
	return capabilities.hasWaydroidBinding ? "bound" : "unbound_restricted";
}
