import { randomUUID } from "node:crypto";
import {
	deviceActionStepSchema,
	type DeviceActionPolicyRequest,
	type DeviceActionPolicyState,
	type DeviceActionStep,
} from "@tsukaima/contracts";
import type { DeviceDriver } from "./drivers/types.ts";

const VLA_SYSTEM_PROMPT = `You are a real-time Vision-Language-Action (VLA) local action-policy controller operating in normalized [0, 1000] viewport coordinates.
Given the subtask objective and current frame, output ONLY compact JSON:
{"done":false,"summary":"short status","steps":[{"kind":"pointer","action":"click","x":500,"y":500}]}
Supported step kinds: pointer, touch, keyboard, gamepad. Set "done":true when the local subtask is achieved.`;

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

interface ParsedVlaDecision {
	readonly done: boolean;
	readonly steps: readonly DeviceActionStep[];
	readonly summary?: string;
}

export function parseVlaActionResponse(rawText: string): ParsedVlaDecision {
	const trimmed = rawText.trim();
	const jsonStart = trimmed.indexOf("{");
	const jsonEnd = trimmed.lastIndexOf("}");
	if (jsonStart === -1 || jsonEnd <= jsonStart) {
		return { done: false, steps: [] };
	}
	try {
		const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as {
			readonly done?: unknown;
			readonly steps?: unknown;
			readonly summary?: unknown;
		};
		const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
		const steps = rawSteps.flatMap((entry) => {
			const checked = deviceActionStepSchema.safeParse(entry);
			return checked.success ? [checked.data] : [];
		});
		return {
			done: parsed.done === true,
			steps,
			...(typeof parsed.summary === "string" ? { summary: parsed.summary.slice(0, 256) } : {}),
		};
	} catch {
		return { done: false, steps: [] };
	}
}

interface ActiveActionPolicyLoop {
	readonly abortController: AbortController;
	cancelled: boolean;
	readonly executionId: string;
	state: DeviceActionPolicyState;
	readonly targetId: string;
}

export interface LocalActionPolicyEngineOptions {
	readonly defaultBackendUrl?: string;
	readonly defaultModel?: string;
	readonly defaultRequestTimeoutMs?: number;
	readonly fetchImpl?: typeof fetch;
	readonly onHumanIntervened: (targetId: string, reason: string) => void;
	readonly onStatusChange: (
		targetId: string,
		state: DeviceActionPolicyState,
		reason?: string,
	) => void;
	readonly resolveDriver: (targetId: string) => DeviceDriver | undefined;
}

export type EdgeAutopilotEngineOptions = LocalActionPolicyEngineOptions;

export class LocalActionPolicyEngine {
	private readonly defaultBackendUrl: string;
	private readonly defaultModel: string;
	private readonly defaultRequestTimeoutMs: number;
	private readonly fetchImpl: typeof fetch;
	private readonly loops = new Map<string, ActiveActionPolicyLoop>();
	private readonly onHumanIntervened: LocalActionPolicyEngineOptions["onHumanIntervened"];
	private readonly onStatusChange: LocalActionPolicyEngineOptions["onStatusChange"];
	private readonly resolveDriver: LocalActionPolicyEngineOptions["resolveDriver"];

	public constructor(options: LocalActionPolicyEngineOptions) {
		this.defaultBackendUrl =
			options.defaultBackendUrl ?? "http://127.0.0.1:8081/v1/chat/completions";
		this.defaultModel = options.defaultModel ?? "gamescaling-0.8b";
		this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.resolveDriver = options.resolveDriver;
		this.onStatusChange = options.onStatusChange;
		this.onHumanIntervened = options.onHumanIntervened;
	}

	public status(targetId: string): DeviceActionPolicyState {
		return this.loops.get(targetId)?.state ?? { active: false };
	}

	public start(request: DeviceActionPolicyRequest): DeviceActionPolicyState {
		const targetId = request.targetId;
		if (targetId === undefined) throw new Error("target_id_required");
		if (request.goal === undefined) throw new Error("autopilot_goal_required");
		const driver = this.resolveDriver(targetId);
		if (driver === undefined) throw new Error(`driver_not_found:${targetId}`);

		// Cancel any previous loop synchronously before registering the new executionId so
		// late callbacks from the superseded loop cannot mutate or delete the new loop.
		const previous = this.loops.get(targetId);
		if (previous !== undefined) {
			previous.cancelled = true;
			previous.abortController.abort(new Error("superseded"));
			this.loops.delete(targetId);
			void driver.releaseAllInputs?.(targetId)?.catch(() => undefined);
			this.onStatusChange(
				targetId,
				{ ...previous.state, active: false, statusReason: "superseded" },
				"superseded",
			);
		}

		const executionId = request.executionId ?? `pol-${randomUUID().slice(0, 12)}`;
		const backendUrl = request.backendUrl ?? this.defaultBackendUrl;
		const model = request.model ?? this.defaultModel;
		const initialState: DeviceActionPolicyState = {
			active: true,
			backendUrl,
			executionId,
			fps: request.fps,
			framesProcessed: 0,
			goal: request.goal,
			...(request.goalId === undefined ? {} : { goalId: request.goalId }),
			model,
			startedAtMs: Date.now(),
			statusReason: "started",
		};
		const loop: ActiveActionPolicyLoop = {
			abortController: new AbortController(),
			cancelled: false,
			executionId,
			state: initialState,
			targetId,
		};
		this.loops.set(targetId, loop);
		this.onStatusChange(targetId, initialState, "started");
		void this.runLoop(driver, loop, request, backendUrl, model);
		return initialState;
	}

	public async stop(
		targetId: string,
		reason = "stopped",
		expectedExecutionId?: string,
	): Promise<DeviceActionPolicyState> {
		const existing = this.loops.get(targetId);
		if (existing === undefined) return { active: false };
		if (expectedExecutionId !== undefined && existing.executionId !== expectedExecutionId) {
			return existing.state;
		}
		existing.cancelled = true;
		existing.abortController.abort(new Error(reason));
		this.loops.delete(targetId);
		const driver = this.resolveDriver(targetId);
		await driver?.releaseAllInputs?.(targetId);
		const finalState: DeviceActionPolicyState = {
			...existing.state,
			active: false,
			statusReason: reason,
		};
		this.onStatusChange(targetId, finalState, reason);
		return finalState;
	}

	public async emergencyStopAll(targetId?: string): Promise<void> {
		const targets = targetId === undefined ? [...this.loops.keys()] : [targetId];
		for (const tid of targets) {
			const driver = this.resolveDriver(tid);
			await driver?.releaseAllInputs?.(tid);
			await this.stop(tid, "emergency_stop");
		}
	}

	private isCurrentLoop(loop: ActiveActionPolicyLoop): boolean {
		return !loop.cancelled && this.loops.get(loop.targetId) === loop;
	}

	private async finishLoop(
		loop: ActiveActionPolicyLoop,
		reason: string,
		driver: DeviceDriver,
	): Promise<void> {
		if (this.loops.get(loop.targetId) !== loop) return;
		loop.cancelled = true;
		loop.abortController.abort(new Error(reason));
		this.loops.delete(loop.targetId);
		await driver.releaseAllInputs?.(loop.targetId);
		const finalState: DeviceActionPolicyState = {
			...loop.state,
			active: false,
			statusReason: reason,
		};
		loop.state = finalState;
		this.onStatusChange(loop.targetId, finalState, reason);
	}

	private async runLoop(
		driver: DeviceDriver,
		loop: ActiveActionPolicyLoop,
		request: DeviceActionPolicyRequest,
		backendUrl: string,
		model: string,
	): Promise<void> {
		const tickIntervalMs = Math.max(33, Math.round(1_000 / request.fps));
		const deadline = Date.now() + request.maxDurationMs;
		const requestTimeoutMs = request.requestTimeoutMs ?? this.defaultRequestTimeoutMs;

		while (this.isCurrentLoop(loop) && Date.now() < deadline) {
			const tickStart = Date.now();
			if (request.yieldOnHumanInput && driver.detectHumanActivity !== undefined) {
				const humanReason = await driver.detectHumanActivity(loop.targetId);
				if (!this.isCurrentLoop(loop)) return;
				if (humanReason !== undefined) {
					loop.cancelled = true;
					loop.abortController.abort(new Error(`human_intervened:${humanReason}`));
					this.loops.delete(loop.targetId);
					await driver.releaseAllInputs?.(loop.targetId);
					this.onHumanIntervened(loop.targetId, humanReason);
					const finalState: DeviceActionPolicyState = {
						...loop.state,
						active: false,
						statusReason: `human_intervened:${humanReason}`,
					};
					loop.state = finalState;
					this.onStatusChange(loop.targetId, finalState, `human_intervened:${humanReason}`);
					return;
				}
			}

			try {
				const obs = await driver.observe({
					fastCapture: true,
					includeFrame: true,
					includeUiTree: false,
					maxUiNodes: 20,
					somGrid: false,
					targetId: loop.targetId,
				});
				if (!this.isCurrentLoop(loop)) return;
				const decision = await this.queryVlaEndpoint({
					backendUrl,
					frameBase64: obs.frame?.base64Data,
					goal: request.goal ?? "",
					mimeType: obs.frame?.mimeType ?? "image/png",
					model,
					requestTimeoutMs,
					signal: loop.abortController.signal,
				});
				if (!this.isCurrentLoop(loop)) return;

				for (const step of decision.steps) {
					if (!this.isCurrentLoop(loop)) break;
					await driver.executePrimitive(loop.targetId, step);
				}
				if (!this.isCurrentLoop(loop)) return;

				loop.state = {
					...loop.state,
					framesProcessed: (loop.state.framesProcessed ?? 0) + 1,
					...(decision.summary === undefined ? {} : { lastActionSummary: decision.summary }),
				};

				if (decision.done) {
					await this.finishLoop(loop, decision.summary ?? "goal_completed", driver);
					return;
				}
			} catch (error) {
				if (!this.isCurrentLoop(loop)) return;
				await this.finishLoop(
					loop,
					`vla_error:${error instanceof Error ? error.message : String(error)}`,
					driver,
				);
				return;
			}

			const elapsed = Date.now() - tickStart;
			if (this.isCurrentLoop(loop) && elapsed < tickIntervalMs) {
				await this.sleepWithAbort(tickIntervalMs - elapsed, loop.abortController.signal);
			}
		}

		if (this.isCurrentLoop(loop)) {
			await this.finishLoop(loop, "max_duration_reached", driver);
		}
	}

	private sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted || ms <= 0) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private async queryVlaEndpoint(input: {
		readonly backendUrl: string;
		readonly frameBase64: string | undefined;
		readonly goal: string;
		readonly mimeType: string;
		readonly model: string;
		readonly requestTimeoutMs: number;
		readonly signal: AbortSignal;
	}): Promise<ParsedVlaDecision> {
		const userContent =
			input.frameBase64 === undefined
				? [{ text: `Goal: ${input.goal}`, type: "text" }]
				: [
						{ text: `Goal: ${input.goal}`, type: "text" },
						{
							image_url: { url: `data:${input.mimeType};base64,${input.frameBase64}` },
							type: "image_url",
						},
					];
		const timeoutSignal = AbortSignal.timeout(input.requestTimeoutMs);
		const combinedSignal = AbortSignal.any([input.signal, timeoutSignal]);
		const response = await this.fetchImpl(input.backendUrl, {
			body: JSON.stringify({
				max_tokens: 256,
				messages: [
					{ content: VLA_SYSTEM_PROMPT, role: "system" },
					{ content: userContent, role: "user" },
				],
				model: input.model,
				temperature: 0.1,
			}),
			headers: { "content-type": "application/json" },
			method: "POST",
			signal: combinedSignal,
		});
		if (!response.ok) {
			throw new Error(`HTTP_${response.status}`);
		}
		const payload = (await response.json()) as {
			readonly choices?: readonly {
				readonly message?: { readonly content?: unknown };
			}[];
		};
		const content = payload.choices?.[0]?.message?.content;
		return typeof content === "string"
			? parseVlaActionResponse(content)
			: { done: false, steps: [] };
	}
}

export const EdgeAutopilotEngine = LocalActionPolicyEngine;
export type EdgeAutopilotEngine = LocalActionPolicyEngine;
