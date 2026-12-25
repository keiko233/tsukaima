#!/usr/bin/env bun
import { hostname as osHostname } from "node:os";
import {
	buildDriversFromSpec,
	DEFAULT_DEVICE_INGRESS_WS_PATH,
	DEFAULT_TSUKAIMA_SERVER_URL,
	resolveDeviceGatewayUrl,
} from "./cli-config.ts";
import { DeviceNodeClient } from "./client.ts";

export {
	buildDriversFromSpec,
	DEFAULT_DEVICE_INGRESS_WS_PATH,
	DEFAULT_TSUKAIMA_SERVER_URL,
	resolveDeviceGatewayUrl,
};

function readFlag(argv: readonly string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	return index === -1 ? undefined : argv[index + 1];
}

function usage(): string {
	return `Usage: bun tools/device-node/src/cli.ts [options]

Options:
  --server <http(s)://host:port>             Main Tsukaima server URL (default: ${DEFAULT_TSUKAIMA_SERVER_URL})
  --gateway <ws(s)://host:port/ws/plugins/device-control/node>
                                             Explicit WebSocket ingress URL override
  --token <tsk_m_...>                        Better Auth machine token or Bearer session token
                                             (or TSUKAIMA_DEVICE_NODE_TOKEN)
  --node-id <id>                             Stable node identifier (default: node-<hostname>)
  --node-name <label>                        Human-readable node display name
  --drivers <linux,android,mock>             Comma-separated drivers to enable (default: linux,android)
  --vla-url <http://.../v1/chat/completions> Optional local VLA endpoint for 15-30 Hz autopilot
  --vla-model <model-id>                     Optional local VLA model name (default: gamescaling-0.8b)
  -h, --help                                 Show this help message`;
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv.includes("-h") || argv.includes("--help")) {
		console.log(usage());
		process.exit(0);
	}
	const gatewayUrl = resolveDeviceGatewayUrl({
		gateway: readFlag(argv, "--gateway") ?? process.env.TSUKAIMA_DEVICE_GATEWAY_URL,
		server: readFlag(argv, "--server") ?? process.env.TSUKAIMA_SERVER_URL,
	});
	const authToken = readFlag(argv, "--token") ?? process.env.TSUKAIMA_DEVICE_NODE_TOKEN;
	const defaultHost = osHostname();
	const nodeId = readFlag(argv, "--node-id") ?? `node-${defaultHost}`;
	const nodeName = readFlag(argv, "--node-name") ?? `${defaultHost} Edge Node`;
	const driverSpec = readFlag(argv, "--drivers") ?? "linux,android";
	const vlaUrl = readFlag(argv, "--vla-url") ?? process.env.TSUKAIMA_VLA_BACKEND_URL;
	const vlaModel = readFlag(argv, "--vla-model") ?? process.env.TSUKAIMA_VLA_MODEL;

	const drivers = buildDriversFromSpec(driverSpec);
	const client = new DeviceNodeClient({
		...(authToken === undefined ? {} : { authToken }),
		...(vlaUrl === undefined ? {} : { defaultVlaBackendUrl: vlaUrl }),
		...(vlaModel === undefined ? {} : { defaultVlaModel: vlaModel }),
		drivers,
		gatewayUrl,
		nodeId,
		nodeName,
		reconnectDelayMs: 2_500,
	});

	const shutdown = async () => {
		console.log("Stopping tsukaima-device-node and releasing all held inputs...");
		await client.close();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	await client.connect();
	console.log(
		`tsukaima-device-node "${nodeId}" connected to ${gatewayUrl} (drivers: ${driverSpec})`,
	);
}

if (import.meta.main) {
	void main();
}
