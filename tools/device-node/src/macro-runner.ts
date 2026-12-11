import {
	normalizedBoundsCenter,
	type DeviceActionStep,
	type DeviceActRequest,
	type DeviceActResult,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import type { DeviceDriver } from "./drivers/types.ts";

function collectNodeStrings(nodes: readonly DeviceUiNode[] | undefined): readonly string[] {
	if (nodes === undefined) return [];
	const out: string[] = [];
	for (const node of nodes) {
		if (node.label !== undefined && node.label.length > 0) out.push(node.label);
		if (node.value !== undefined && node.value.length > 0) out.push(node.value);
	}
	return out;
}

async function resolveRefStep(
	driver: DeviceDriver,
	targetId: string,
	step: DeviceActionStep,
): Promise<DeviceActionStep> {
	if (
		(step.kind !== "pointer" && step.kind !== "touch") ||
		step.targetRef === undefined ||
		(step.x !== undefined && step.y !== undefined)
	) {
		return step;
	}
	const obs = await driver.observe({
		includeFrame: false,
		includeUiTree: true,
		maxUiNodes: 150,
		somGrid: false,
		targetId,
	});
	const matched = obs.uiNodes?.find((node) => node.ref === step.targetRef);
	if (matched === undefined) {
		throw new Error(`target_ref_not_found:${step.targetRef}`);
	}
	const center = normalizedBoundsCenter(matched.bounds);
	return {
		...step,
		x: step.x ?? center.x,
		y: step.y ?? center.y,
	};
}

export async function executeMicroMacro(input: {
	readonly driver: DeviceDriver;
	readonly onHumanIntervened?: (reason: string) => void;
	readonly request: DeviceActRequest;
}): Promise<DeviceActResult> {
	const { driver, onHumanIntervened, request } = input;
	let completedSteps = 0;

	for (const rawStep of request.steps) {
		if (request.yieldOnHumanInput && driver.detectHumanActivity !== undefined) {
			const humanReason = await driver.detectHumanActivity(request.targetId);
			if (humanReason !== undefined) {
				await driver.releaseAllInputs?.(request.targetId);
				onHumanIntervened?.(humanReason);
				return {
					abortedReason: `human_intervened:${humanReason}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
		}

		if (rawStep.kind === "wait_ui") {
			const deadline = Date.now() + rawStep.timeoutMs;
			let matched = false;
			while (Date.now() <= deadline) {
				const snap = await driver.observe({
					includeFrame: false,
					includeUiTree: true,
					maxUiNodes: 150,
					somGrid: false,
					targetId: request.targetId,
				});
				const nodes = snap.uiNodes ?? [];
				const found = nodes.some((node) => {
					const roleOk =
						rawStep.role === undefined || node.role.toLowerCase() === rawStep.role.toLowerCase();
					const textOk =
						rawStep.textContains === undefined ||
						(node.label ?? "").toLowerCase().includes(rawStep.textContains.toLowerCase()) ||
						(node.value ?? "").toLowerCase().includes(rawStep.textContains.toLowerCase());
					return roleOk && textOk;
				});
				if (found) {
					matched = true;
					break;
				}
				await Bun.sleep(100);
			}
			if (!matched) {
				return {
					abortedReason: `wait_ui_timeout:${rawStep.textContains ?? rawStep.role ?? "selector"}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
			completedSteps += 1;
			continue;
		}

		if (rawStep.kind === "assert_text") {
			const snap = await driver.observe({
				includeFrame: false,
				includeUiTree: true,
				maxUiNodes: 150,
				somGrid: false,
				targetId: request.targetId,
			});
			const needle = rawStep.textContains.toLowerCase();
			const hasMatch = collectNodeStrings(snap.uiNodes).some((str) =>
				str.toLowerCase().includes(needle),
			);
			const ok = rawStep.negate === true ? !hasMatch : hasMatch;
			if (!ok) {
				return {
					abortedReason: `assert_text_failed:${rawStep.negate === true ? "!" : ""}${rawStep.textContains}`,
					completedSteps,
					ok: false,
					targetId: request.targetId,
					totalSteps: request.steps.length,
				};
			}
			completedSteps += 1;
			continue;
		}

		try {
			const resolved = await resolveRefStep(driver, request.targetId, rawStep);
			await driver.executePrimitive(request.targetId, resolved);
			completedSteps += 1;
			if (request.settleMs > 0) await Bun.sleep(request.settleMs);
		} catch (error) {
			return {
				abortedReason: error instanceof Error ? error.message : String(error),
				completedSteps,
				ok: false,
				targetId: request.targetId,
				totalSteps: request.steps.length,
			};
		}
	}

	const observation = request.observeAfter
		? await driver.observe({
				includeFrame: true,
				includeUiTree: true,
				maxUiNodes: 80,
				somGrid: true,
				targetId: request.targetId,
			})
		: undefined;

	return {
		completedSteps,
		...(observation === undefined ? {} : { observation }),
		ok: true,
		targetId: request.targetId,
		totalSteps: request.steps.length,
	};
}
