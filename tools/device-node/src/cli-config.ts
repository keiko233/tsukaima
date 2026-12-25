import { AndroidAdbDriver } from "./drivers/android-adb.ts";
import { LinuxDesktopDriver } from "./drivers/linux-desktop.ts";
import { MockDeviceDriver } from "./drivers/mock-driver.ts";
import type { DeviceDriver } from "./drivers/types.ts";

export const DEFAULT_DEVICE_INGRESS_WS_PATH = "/ws/plugins/device-control/node";
export const DEFAULT_TSUKAIMA_SERVER_URL = "http://127.0.0.1:7420";

export function resolveDeviceGatewayUrl(input: {
	readonly gateway?: string | undefined;
	readonly server?: string | undefined;
}): string {
	const explicitGateway = input.gateway?.trim();
	if (explicitGateway !== undefined && explicitGateway.length > 0) {
		return explicitGateway;
	}
	const baseServer = (input.server?.trim() || DEFAULT_TSUKAIMA_SERVER_URL).replace(/\/+$/u, "");
	const wsOrigin = baseServer.startsWith("https://")
		? `wss://${baseServer.slice("https://".length)}`
		: baseServer.startsWith("http://")
			? `ws://${baseServer.slice("http://".length)}`
			: baseServer;
	return `${wsOrigin}${DEFAULT_DEVICE_INGRESS_WS_PATH}`;
}

export function buildDriversFromSpec(spec: string): readonly DeviceDriver[] {
	const names = spec
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s.length > 0);
	const drivers: DeviceDriver[] = [];
	for (const name of names) {
		if (name === "linux" || name === "desktop") {
			drivers.push(new LinuxDesktopDriver());
		} else if (name === "android" || name === "adb" || name === "scrcpy") {
			drivers.push(new AndroidAdbDriver());
		} else if (name === "mock" || name === "virtual") {
			drivers.push(new MockDeviceDriver());
		} else {
			throw new Error(`Unknown driver "${name}". Supported: linux, android, mock`);
		}
	}
	return drivers;
}
