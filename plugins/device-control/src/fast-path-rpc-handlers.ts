import { isPlainObject } from "es-toolkit";
import { normalizedBoundsSchema, type GroundingSource } from "@tsukaima/contracts";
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
		const annotateSom = typeof record.annotateSom === "boolean" ? record.annotateSom : undefined;
		const includeUiTree =
			typeof record.includeUiTree === "boolean" ? record.includeUiTree : undefined;
		const roi = record.roi === undefined ? undefined : normalizedBoundsSchema.parse(record.roi);
		const groundingOrder = Array.isArray(record.groundingOrder)
			? (record.groundingOrder as readonly GroundingSource[])
			: undefined;
		const hotspotTemplates = Array.isArray(record.hotspotTemplates)
			? (record.hotspotTemplates as readonly HotspotTemplateCandidate[])
			: undefined;
		return await gateway.fastPathObserve(
			{
				...(annotateSom === undefined ? {} : { annotateSom }),
				...(groundingOrder === undefined ? {} : { groundingOrder }),
				...(hotspotTemplates === undefined ? {} : { hotspotTemplates }),
				...(includeUiTree === undefined ? {} : { includeUiTree }),
				...(outputId === undefined ? {} : { outputId }),
				...(privacyFailClosed === undefined ? {} : { privacyFailClosed }),
				...(roi === undefined ? {} : { roi }),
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
