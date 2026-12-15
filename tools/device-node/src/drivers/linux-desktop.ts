import {
	normalizedBoundsCenter,
	type DeviceActionStep,
	type DeviceCapability,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceResolution,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import { tryExecuteLinuxAtSpiAction } from "./linux-a11y-bridge.ts";
import { createKdeEiInputBackend, type KdeEiInputBackend } from "./kde-ei-input-bridge.ts";
import {
	captureLinuxScreenshot,
	detectLinuxActiveWindow,
	detectLinuxResolution,
	formatMissingFrameReason,
	hasSessionTool,
	parseJpegDimensions,
	parsePngDimensions,
	probeLinuxAtSpiNodes,
	SESSION_DISCOVERY_SCRIPT,
	type DiscoveredLinuxSession,
	type LinuxCaptureBackendCache,
} from "./linux-capture.ts";
import {
	executeLinuxPrimitiveStep,
	normalizeWaylandMod,
	readLinuxPointerLocation,
} from "./linux-input.ts";
import {
	buildLocalLinuxSession,
	parseDiscoveredLinuxSession,
	resolveLinuxTargetProfile,
} from "./linux-session.ts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type AccessibilityActionStep,
	type CommandRunner,
	type DeviceDriver,
	type ExecCommandOptions,
	type ExecCommandResult,
} from "./types.ts";

export { parseJpegDimensions, parsePngDimensions, type DiscoveredLinuxSession };

const HUMAN_POINTER_DRIFT_PX = 24;

export interface LinuxDesktopDriverOptions {
	readonly allowHeadlessTarget?: boolean;
	readonly display?: string;
	readonly enableAtSpi?: boolean;
	readonly hostLabel?: string;
	readonly includeShellCapability?: boolean;
	readonly remote?: boolean;
	readonly resolution?: DeviceResolution;
	readonly runner?: CommandRunner;
	readonly sessionType?: "x11" | "wayland";
	readonly targetId?: string;
}

export class LinuxDesktopDriver implements DeviceDriver {
	private readonly allowHeadlessTarget: boolean;
	private cachedSession: DiscoveredLinuxSession | undefined;
	private captureCache: LinuxCaptureBackendCache = {};
	private readonly enableAtSpi: boolean;
	private readonly explicitDisplay: string | undefined;
	private readonly explicitSessionType: "x11" | "wayland" | undefined;
	private readonly fallbackResolution: DeviceResolution;
	private readonly heldKeys = new Set<string>();
	private readonly hostLabel: string | undefined;
	public readonly id = "linux-desktop";
	private readonly includeShellCapability: boolean;
	private lastObservedResolution: DeviceResolution | undefined;
	private lastSyntheticPointer: { readonly x: number; readonly y: number } | undefined;
	private readonly remote: boolean;
	private readonly runner: CommandRunner;
	private kdeEi: KdeEiInputBackend | undefined;
	private readonly targetId: string;

	public constructor(options: LinuxDesktopDriverOptions = {}) {
		this.runner = options.runner ?? createBunCommandRunner();
		this.remote = options.remote === true;
		this.allowHeadlessTarget = options.allowHeadlessTarget === true;
		this.includeShellCapability = options.includeShellCapability === true;
		this.hostLabel = options.hostLabel;
		this.explicitDisplay = options.display;
		this.explicitSessionType = options.sessionType;
		this.fallbackResolution = options.resolution ?? { height: 1080, width: 1920 };
		this.enableAtSpi = options.enableAtSpi !== false;
		const defaultSession =
			options.sessionType ??
			(process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY !== undefined
				? "wayland"
				: "x11");
		this.targetId = options.targetId ?? `linux:${defaultSession}-0`;
	}

	public get currentSession(): DiscoveredLinuxSession | undefined {
		return this.cachedSession;
	}

	private describeInputBackend(session: DiscoveredLinuxSession): string {
		if (session.kind === "headless") return "none";
		return resolveLinuxTargetProfile({
			enableAtSpi: this.enableAtSpi,
			includeShellCapability: this.includeShellCapability,
			session,
		}).inputBackend;
	}

	private setCachedSession(next: DiscoveredLinuxSession): DiscoveredLinuxSession {
		const prev = this.cachedSession;
		if (prev?.kind !== next.kind || prev?.display !== next.display) {
			this.captureCache = {};
		}
		if (prev?.display !== next.display) {
			this.closeKdeEi();
			this.kdeEi = undefined;
		}
		this.cachedSession = next;
		return next;
	}

	private async resolveSession(forceRefresh = false): Promise<DiscoveredLinuxSession> {
		if (!forceRefresh && this.cachedSession !== undefined) {
			return this.cachedSession;
		}
		if (this.explicitSessionType !== undefined || !this.remote) {
			return this.setCachedSession(
				buildLocalLinuxSession({
					explicitDisplay: this.explicitDisplay,
					explicitSessionType: this.explicitSessionType,
				}),
			);
		}

		const res = await this.runner.run(["sh", "-c", SESSION_DISCOVERY_SCRIPT], {
			timeoutMs: 4_000,
		});
		if (res.exitCode === 0) {
			return this.setCachedSession(parseDiscoveredLinuxSession(decodeUtf8(res.stdout)));
		}
		return this.setCachedSession({ env: {}, kind: "headless" });
	}

	private spawn(command: readonly string[]) {
		const session = this.cachedSession;
		if (
			session === undefined ||
			!("spawn" in this.runner) ||
			typeof this.runner.spawn !== "function"
		) {
			throw new Error("persistent input is unavailable");
		}
		return this.runner.spawn(command, { env: session.env });
	}

	private async exec(
		command: readonly string[],
		options?: ExecCommandOptions,
	): Promise<ExecCommandResult> {
		const session = await this.resolveSession(false);
		const mergedEnv =
			Object.keys(session.env).length === 0 && options?.env === undefined
				? undefined
				: { ...session.env, ...options?.env };
		return await this.runner.run(command, {
			...options,
			...(mergedEnv === undefined ? {} : { env: mergedEnv }),
		});
	}

	private async detectResolution(session: DiscoveredLinuxSession): Promise<DeviceResolution> {
		const detected = await detectLinuxResolution(
			(cmd, opts) => this.exec(cmd, opts),
			session,
			this.lastObservedResolution,
			this.fallbackResolution,
		);
		if (detected.observed !== undefined) {
			this.lastObservedResolution = detected.observed;
		}
		return detected.resolution;
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		const session = await this.resolveSession(this.remote);
		if (session.kind === "headless") {
			if (!this.allowHeadlessTarget) return [];
			const capabilities: DeviceCapability[] = this.includeShellCapability
				? ["shell", "system"]
				: ["system"];
			const prefix = this.hostLabel ?? "Linux Host";
			return [
				{
					capabilities,
					label: `${prefix} (Headless SSH)`,
					platform: "linux",
					resolution: this.lastObservedResolution ?? this.fallbackResolution,
					targetId: this.targetId,
				},
			];
		}

		const [resolution, activeApp] = await Promise.all([
			this.detectResolution(session),
			detectLinuxActiveWindow((cmd, opts) => this.exec(cmd, opts), session),
		]);
		const profile = resolveLinuxTargetProfile({
			enableAtSpi: this.enableAtSpi,
			includeShellCapability: this.includeShellCapability,
			session,
		});
		const prefix = this.hostLabel ?? "Linux Desktop";
		return [
			{
				...(activeApp === undefined ? {} : { activeApp }),
				capabilities: profile.capabilities,
				captureBackend: profile.captureBackend,
				inputBackend: profile.inputBackend,
				label: `${prefix} (${session.kind.toUpperCase()}${session.display ? ` ${session.display}` : ""})`,
				platform: "linux",
				resolution,
				targetId: this.targetId,
			},
		];
	}

	public async detectHumanActivity(_targetId: string): Promise<string | undefined> {
		const session = await this.resolveSession(false);
		if (this.lastSyntheticPointer === undefined) return undefined;
		const loc = await readLinuxPointerLocation((cmd, opts) => this.exec(cmd, opts), session);
		if (loc === undefined) return undefined;
		const dx = Math.abs(loc.x - this.lastSyntheticPointer.x);
		const dy = Math.abs(loc.y - this.lastSyntheticPointer.y);
		if (dx > HUMAN_POINTER_DRIFT_PX || dy > HUMAN_POINTER_DRIFT_PX) {
			this.lastSyntheticPointer = loc;
			return `physical_pointer_drift(${dx}px,${dy}px)`;
		}
		return undefined;
	}

	public async releaseAllInputs(_targetId?: string): Promise<void> {
		const usedKdeEi = this.kdeEi !== undefined;
		this.closeKdeEi();
		const keys = [...this.heldKeys];
		this.heldKeys.clear();
		if (usedKdeEi || keys.length === 0) return;
		const session = await this.resolveSession(false);
		for (const key of keys) {
			if (session.kind === "wayland" && hasSessionTool(session, "wtype")) {
				await this.exec(["wtype", "-m", normalizeWaylandMod(key)], { timeoutMs: 1_500 });
			} else if (session.kind === "wayland" && hasSessionTool(session, "ydotool")) {
				await executeLinuxPrimitiveStep(
					{
						exec: (cmd, opts) => this.exec(cmd, opts),
						heldKeys: new Set(),
						onSyntheticPointer: () => undefined,
						resolution: this.lastObservedResolution ?? this.fallbackResolution,
						session,
					},
					{ action: "up", key, kind: "keyboard" },
				);
			} else if (session.kind === "x11" && hasSessionTool(session, "xdotool")) {
				await this.exec(["xdotool", "keyup", key], { timeoutMs: 1_500 });
			}
		}
	}

	public async observe(options: DeviceObserveOptions): Promise<DeviceObservationResult> {
		const shouldRefresh = this.remote && this.cachedSession?.kind === "headless";
		const session = await this.resolveSession(shouldRefresh);
		if (session.kind === "headless") {
			return {
				capturedAtMs: Date.now(),
				...(options.includeFrame
					? { frameUnavailableReason: formatMissingFrameReason(session) }
					: {}),
				resolution: this.lastObservedResolution ?? this.fallbackResolution,
				targetId: options.targetId,
			};
		}
		const execFn = (cmd: readonly string[], opts?: ExecCommandOptions) => this.exec(cmd, opts);
		const hintRes = this.lastObservedResolution ?? this.fallbackResolution;
		const [detectedRes, activeApp, capturedFrame] = await Promise.all([
			options.fastCapture && this.lastObservedResolution !== undefined
				? Promise.resolve(this.lastObservedResolution)
				: this.detectResolution(session),
			detectLinuxActiveWindow(execFn, session),
			options.includeFrame
				? captureLinuxScreenshot(
						execFn,
						session,
						hintRes,
						options.fastCapture === true,
						this.captureCache,
					)
				: Promise.resolve(undefined),
		]);
		const resolution = capturedFrame?.dimensions ?? detectedRes;
		if (capturedFrame?.dimensions !== undefined) {
			this.lastObservedResolution = capturedFrame.dimensions;
		}
		const uiNodes =
			options.includeUiTree && this.enableAtSpi
				? await probeLinuxAtSpiNodes(execFn, resolution, options.maxUiNodes, session)
				: undefined;

		return {
			...(activeApp === undefined ? {} : { activeApp }),
			...(capturedFrame?.backend === undefined ? {} : { captureBackend: capturedFrame.backend }),
			capturedAtMs: Date.now(),
			...(capturedFrame === undefined
				? options.includeFrame
					? { frameUnavailableReason: formatMissingFrameReason(session) }
					: {}
				: {
						frame: {
							base64Data: Buffer.from(capturedFrame.bytes).toString("base64"),
							height: resolution.height,
							mimeType: capturedFrame.mimeType,
							somAnnotated: false,
							width: resolution.width,
						},
					}),
			inputBackend: this.describeInputBackend(session),
			resolution,
			targetId: options.targetId,
			...(uiNodes === undefined ? {} : { uiNodes }),
		};
	}

	/**
	 * Execute semantic accessibility actions directly via AT-SPI2 (`Atspi.Action` / `EditableText` /
	 * `Component.grab_focus`) without moving the physical mouse cursor; fall back cleanly to
	 * normalized pointer/keyboard synthesis when a custom toolkit omits the AT-SPI interface.
	 */
	public async executeAccessibilityAction(
		targetId: string,
		step: AccessibilityActionStep,
		node: DeviceUiNode,
	): Promise<void> {
		const session = await this.resolveSession(false);
		const resolution = this.lastObservedResolution ?? (await this.detectResolution(session));
		if (this.enableAtSpi && hasSessionTool(session, "atspi")) {
			const handled = await tryExecuteLinuxAtSpiAction({
				exec: (cmd, opts) => this.exec(cmd, opts),
				node,
				resolution,
				step,
			});
			if (handled) return;
		}

		const center = normalizedBoundsCenter(node.bounds);
		if (step.action === "scroll_forward" || step.action === "scroll_backward") {
			await this.executePrimitive(targetId, {
				action: "scroll",
				deltaY: step.action === "scroll_forward" ? 240 : -240,
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			return;
		}
		if (step.action === "long_click") {
			await this.executePrimitive(targetId, {
				action: "right_click",
				kind: "pointer",
				x: center.x,
				y: center.y,
			});
			return;
		}
		await this.executePrimitive(targetId, {
			action: "click",
			kind: "pointer",
			x: center.x,
			y: center.y,
		});
		if (step.action === "clear_text" || step.action === "set_text") {
			await this.executePrimitive(targetId, {
				action: "hotkey",
				keys: ["ctrl", "a"],
				kind: "keyboard",
			});
			await this.executePrimitive(targetId, {
				action: "press",
				key: "BackSpace",
				kind: "keyboard",
			});
			if (step.action === "set_text" && step.text !== undefined && step.text.length > 0) {
				await this.executePrimitive(targetId, {
					action: "type_text",
					kind: "keyboard",
					text: step.text,
				});
			}
		}
	}

	public async executePrimitive(_targetId: string, step: DeviceActionStep): Promise<void> {
		const shouldRefresh = this.remote && this.cachedSession?.kind === "headless";
		const session = await this.resolveSession(shouldRefresh);
		if (session.kind === "headless") {
			throw new Error("linux_input_unavailable: no active Wayland or X11 display session");
		}
		const resolution = await this.detectResolution(session);
		if (session.compositor === "kde" && this.kdeEi === undefined) {
			this.kdeEi = createKdeEiInputBackend(session, (command) => this.spawn(command));
		}
		await executeLinuxPrimitiveStep(
			{
				exec: (cmd, opts) => this.exec(cmd, opts),
				heldKeys: this.heldKeys,
				onSyntheticPointer: (pt) => {
					this.lastSyntheticPointer = pt;
				},
				resolution,
				session,
				...(this.kdeEi === undefined ? {} : { kdeEi: this.kdeEi }),
			},
			step,
		);
	}

	public async close(): Promise<void> {
		await this.releaseAllInputs();
	}

	private closeKdeEi(): void {
		this.kdeEi?.close();
		this.kdeEi = undefined;
	}
}
