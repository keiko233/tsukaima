import { describe, expect, test } from "bun:test";
import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { i18n as deviceControlI18n } from "../../../../plugins/device-control/src/i18n.ts";
import { deviceControlManifest } from "../../../../plugins/device-control/src/manifest.ts";
import { DeviceFloatingViewerHost } from "../../../../plugins/device-control/src/ui-floating-viewer.tsx";
import {
	closeFloatingViewer,
	openFloatingViewer,
} from "../../../../plugins/device-control/src/ui-viewer-store.ts";

const plugin: PluginSummary = {
	apiVersion: "1",
	config: { enabled: true },
	configSchema: deviceControlManifest.configSchema,
	enabled: 1,
	id: "device-control",
	kind: "builtin",
	name: "device-control",
	permissions: deviceControlManifest.permissions,
	runMode: "host",
	secretKeys: deviceControlManifest.secretKeys,
	secretsSet: [],
	status: null,
	version: "0.1.0",
};

const target: DeviceTargetDescriptor = {
	capabilities: ["frame.capture", "ui.tree"],
	label: "Test Display A",
	platform: "linux",
	resolution: { height: 720, width: 1280 },
	targetId: "test-target:alpha",
};

function renderHost() {
	return renderToStaticMarkup(
		<PluginPanelProvider
			value={{
				config: { save: async () => {}, saving: false, secretsSet: [], value: { enabled: true } },
				i18n: deviceControlI18n.bind("en"),
				notify: { error: () => {}, info: () => {}, success: () => {} },
				plugin,
				refresh: async () => {},
				rpc: { call: async <T,>() => ({ ok: true }) as T },
				status: null,
			}}
		>
			<DeviceFloatingViewerHost />
		</PluginPanelProvider>,
	);
}

describe("device-control floating viewer host", () => {
	test("renders open viewers from module state and clears them on close", () => {
		openFloatingViewer(target);
		try {
			const html = renderHost();
			expect(html).toContain(target.label);
			expect(html).toContain("Drag to move");

			closeFloatingViewer(target.targetId);
			expect(renderHost()).toBe("");
		} finally {
			closeFloatingViewer(target.targetId);
		}
	});
});
