import { isPlainObject } from "es-toolkit";
import type { GroundingSource } from "@tsukaima/contracts";
import type { PluginContext } from "@tsukaima/sdk";
import type { HotspotTemplateCandidate } from "./fast-path-gateway.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

export function registerFastPathRpcHandlers(
	context: PluginContext,
	gateway: DeviceGatewayService,
): void {
	context.rpc.register("fenceState", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
		if (targetId.length === 0) throw new Error("targetId is required");
		return await gateway.fenceState(targetId);
	});

	context.rpc.register("fastPathObserve", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
		if (targetId.length === 0) throw new Error("targetId is required");
		const outputId =
			typeof record.outputId === "string" && record.outputId.trim().length > 0
				? record.outputId.trim()
				: undefined;
		const privacyFailClosed =
			typeof record.privacyFailClosed === "boolean" ? record.privacyFailClosed : undefined;
		const groundingOrder = Array.isArray(record.groundingOrder)
			? (record.groundingOrder as readonly GroundingSource[])
			: undefined;
		const hotspotTemplates = Array.isArray(record.hotspotTemplates)
			? (record.hotspotTemplates as readonly HotspotTemplateCandidate[])
			: undefined;
		return await gateway.fastPathObserve(
			{
				...(groundingOrder === undefined ? {} : { groundingOrder }),
				...(hotspotTemplates === undefined ? {} : { hotspotTemplates }),
				...(outputId === undefined ? {} : { outputId }),
				...(privacyFailClosed === undefined ? {} : { privacyFailClosed }),
				targetId,
			},
			AbortSignal.timeout(15_000),
		);
	});

	context.rpc.register("dispatchActionChunk", async (input) => {
		const record = isPlainObject(input) ? input : {};
		const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
		if (targetId.length === 0) throw new Error("targetId is required");
		const chunk = "chunk" in record ? record.chunk : record;
		return await gateway.dispatchActionChunk(targetId, chunk, AbortSignal.timeout(25_000));
	});

	context.rpc.register("sendFastInput", (input) => gateway.sendFastInput(input));
}
