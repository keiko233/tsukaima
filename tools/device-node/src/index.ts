export {
	EdgeAutopilotEngine,
	LocalActionPolicyEngine,
	parseVlaActionResponse,
	type EdgeAutopilotEngineOptions,
	type LocalActionPolicyEngineOptions,
} from "./autopilot-loop.ts";
export {
	buildDriversFromSpec,
	DEFAULT_DEVICE_INGRESS_WS_PATH,
	DEFAULT_TSUKAIMA_SERVER_URL,
	resolveDeviceGatewayUrl,
} from "./cli-config.ts";
export { DeviceNodeClient, type DeviceNodeClientOptions } from "./client.ts";
export { AndroidAdbDriver, type AndroidAdbDriverOptions } from "./drivers/android-adb.ts";
export {
	AdbCliController,
	parseAdbDevicesDetailed,
	parseAdbMdnsServices,
	parseAdbVersion,
	resolveAdbKeyPaths,
	type AdbCliControllerOptions,
} from "./drivers/android-adb-client.ts";
export {
	AndroidFastCaptureBridge,
	buildAndroidPinchShellScript,
	executeAndroidAccessibilityStep,
	isLikelyFullscreenGamePackage,
	type AndroidCaptureBackend,
	type CapturedAndroidFrame,
} from "./drivers/android-fast-bridge.ts";
export { parseAndroidUiautomatorXml } from "./drivers/android-xml.ts";
export {
	computeLumaFrameDelta,
	computeMeanLuma,
	cropRgbaSurfaceNormalized,
	decodeAndroidRawScreencap,
	decodePngSurface,
	encodePngSurface,
	extractRoiLumaGrid,
	type LumaGrid,
	type RgbaImageSurface,
} from "./drivers/image-surface.ts";
export {
	ATSPI_EXEC_ACTION_SCRIPT,
	ATSPI_TREE_PROBE_SCRIPT,
	normalizeLinuxAtSpiEntries,
	tryExecuteLinuxAtSpiAction,
	type RawLinuxAtSpiEntry,
} from "./drivers/linux-a11y-bridge.ts";
export {
	decodeCapturedImageBytes,
	parseJpegDimensions,
	type CapturedLinuxFrame,
	type LinuxCaptureBackendCache,
} from "./drivers/linux-capture.ts";
export {
	LinuxDesktopDriver,
	parsePngDimensions,
	type DiscoveredLinuxSession,
	type LinuxDesktopDriverOptions,
} from "./drivers/linux-desktop.ts";
export {
	assertLinuxExecSucceeded,
	parseDiscoveredLinuxSession,
	resolveLinuxTargetProfile,
	SESSION_DISCOVERY_SCRIPT,
	type LinuxCompositorKind,
} from "./drivers/linux-session.ts";
export { MockDeviceDriver, TINY_PNG_BASE64, type MockTargetState } from "./drivers/mock-driver.ts";
export {
	buildRemoteShellCommand,
	parseSshVersion,
	parseWaydroidStatusOutput,
	posixShellQuote,
	SshCommandRunner,
	SshKeyManager,
	type SshCommandRunnerOptions,
	type SshKeyManagerOptions,
} from "./drivers/ssh-runner.ts";
export {
	createBunCommandRunner,
	decodeUtf8,
	type AccessibilityActionStep,
	type CommandRunner,
	type DeviceDriver,
	type ExecCommandOptions,
	type ExecCommandResult,
	type PersistentCommandProcess,
} from "./drivers/types.ts";
export { executeMicroMacro } from "./macro-runner.ts";
export { EdgeWatcherEngine } from "./watcher-engine.ts";
