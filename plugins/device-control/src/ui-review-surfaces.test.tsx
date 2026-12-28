import { describe, expect, test } from "bun:test";
import type { DeviceTargetDescriptor, DeviceUiNode } from "@tsukaima/contracts";
import { PluginPanelProvider, type PluginSummary } from "@tsukaima/sdk/ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceControlSnapshot } from "./config.ts";
import { i18n } from "./i18n.ts";
import { deviceControlManifest } from "./manifest.ts";
import { DeviceEmergencyStopButton } from "./ui-emergency-stop-button.tsx";
import { DeviceFloatingViewerHost } from "./ui-floating-viewer.tsx";
import { DevicePopupViewer } from "./ui-popup-viewer.tsx";
import { DeviceSomVectorOverlay } from "./ui-som-overlay.tsx";
import { DeviceTakeoverModal } from "./ui-takeover-modal.tsx";
import { closeFloatingViewer, openFloatingViewer } from "./ui-viewer-store.ts";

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
	capabilities: ["frame.capture", "ui.tree", "touch", "keyboard", "system"],
	label: "Test Tablet A",
	platform: "android",
	resolution: { height: 1200, width: 1920 },
	targetId: "android:test-tablet-a",
};

const snapshot: DeviceControlSnapshot = {
	activeAutopilots: 0,
	allowRemoteShell: true,
	enabled: true,
	events: [],
	hostAdbEnabled: true,
	hostSshEnabled: true,
	httpHealthEndpoint: null,
	ingressScope: "ingress:device-control",
	listenEndpoint: "ws://127.0.0.1:7420/ws/plugins/device-control/node",
	listening: true,
	nodes: [
		{
			connectedAtMs: 1_700_000_000_000,
			lastHeartbeatMs: 1_700_000_005_000,
			nodeId: "node-a",
			nodeName: "Test Node A",
			targets: [target],
			version: "1.0.0",
		},
	],
	watchers: [],
};

function renderWithHost(node: React.ReactElement, locale: "en" | "zh-cn" = "zh-cn", disconnected = false) {
	return renderToStaticMarkup(
		<PluginPanelProvider
			value={{
				config: { save: async () => {}, saving: false, secretsSet: [], value: { enabled: true } },
				connection: {
					connected: !disconnected,
					disconnected,
					lastEventAt: null,
					retry: () => {},
				},
				i18n: i18n.bind(locale),
				notify: { error: () => {}, info: () => {}, success: () => {} },
				plugin,
				refresh: async () => {},
				rpc: { call: async <T,>() => ({ ok: true }) as T },
				status: null,
			}}
		>
			{node}
		</PluginPanelProvider>,
	);
}

describe("device-control review surfaces (D1, D2, D4, D5)", () => {
	test("shared emergency stop button uses 全部急停 and stays enabled while disconnected (P-PL-09)", () => {
		const html = renderWithHost(<DeviceEmergencyStopButton />, "zh-cn", true);
		expect(html).toContain("全部急停");
		expect(html).not.toContain("全局紧急停止");
		expect(html).not.toContain('aria-disabled="true"');
		expect(html).not.toContain("disabled=");
	});

	test("pop-out window renders emergency stop in its header bar (D1 / P-PL-17)", () => {
		const onlineHtml = renderWithHost(
			<DevicePopupViewer snapshot={snapshot} targetId={target.targetId} />,
			"zh-cn",
		);
		expect(onlineHtml).toContain("全部急停");
		expect(onlineHtml).toContain(target.label);

		const offlineHtml = renderWithHost(
			<DevicePopupViewer snapshot={snapshot} targetId="android:missing" />,
			"zh-cn",
		);
		expect(offlineHtml).toContain("全部急停");
	});

	test("floating viewer title bar renders emergency stop (D1 / P-PL-17)", () => {
		openFloatingViewer(target);
		try {
			const html = renderWithHost(<DeviceFloatingViewerHost />, "zh-cn");
			expect(html).toContain("全部急停");
			expect(html).toContain(target.label);
		} finally {
			closeFloatingViewer(target.targetId);
		}
	});

	test("console modal renders inside a real Dialog with emergency stop, no jargon chips, and stage SoM copy (D1, D2, P-PL-17)", () => {
		const html = renderWithHost(
			<DeviceTakeoverModal target={target} onClose={() => {}} />,
			"zh-cn",
		);
		expect(html).toContain("全部急停");
		expect(html).toContain('role="dialog"');
		expect(html).toContain("显示识别到的控件");
		expect(html).not.toContain("WebSocket 实时流");
		expect(html).not.toContain("RPC 兼容回退");
		expect(html).not.toContain("WebCodecs");
		expect(html).not.toContain("矢量 SoM");
	});

	test("SoM overlay renders only detected control bounds with no dashed axis grid (D4 / P-PL-18)", () => {
		const sampleNodes: DeviceUiNode[] = [
			{
				bounds: { height: 100, width: 200, x: 100, y: 200 },
				enabled: true,
				interactive: true,
				label: "Action",
				ref: "#1",
				role: "button",
			},
		];
		const html = renderWithHost(
			<DeviceSomVectorOverlay
				hoveredNode={null}
				interactive
				nodes={sampleNodes}
				onHoverNode={() => {}}
				onTriggerA11y={() => {}}
			/>,
			"zh-cn",
		);
		expect(html).toContain("<rect");
		expect(html).toContain("#1");
		expect(html).not.toContain("<line");
		expect(html).not.toContain("stroke-dasharray");
	});
});
